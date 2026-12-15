// Telegram channel submission bot (multi-tenant) — Cloudflare Workers + D1, no build step.
// Secrets: BOT_TOKEN, WEBHOOK_SECRET. Vars: CHANNEL_ID, OWNER_IDS (comma separated).
const enc = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);

async function hmacHex(keyBytes, msg) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// Telegram Mini App initData validation: secret = HMAC_SHA256("WebAppData", bot_token)
async function validateInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash'); if (!hash) return null;
  params.delete('hash');
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secretHex = await hmacHex(enc.encode('WebAppData'), botToken);
  const secretBytes = Uint8Array.from(secretHex.match(/../g).map(h => parseInt(h, 16)));
  const expected = await hmacHex(secretBytes, check);
  if (!timingSafeEqual(expected, hash)) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (!authDate || now() - authDate > 86400) return null;
  try { return JSON.parse(params.get('user') || 'null'); } catch { return null; }
}
const owners = env => String(env.OWNER_IDS || '').split(',').map(s => s.trim()).filter(Boolean).map(Number);
const channels = env => {
  const list = String(env.CHANNELS || '').split(',').map(x => x.trim()).filter(Boolean);
  return list.length ? list : [env.CHANNEL_ID || '@yourchannel'];
};
// Multi-tenant: anyone can add this bot as a channel admin and use it for
// their own channel. Each channel is a tenant; submissions, bans, review
// rights and stats are scoped per tenant. The home channel (@yourchannel)
// is tenant 1 and keeps its original behaviour.
const botUsername = env => env.BOT_USERNAME || 'your_submit_bot';
const submitLink = (env, tenant) => `https://t.me/${botUsername(env)}?start=t${tenant.id}`;
// One tap: pick a channel and add this bot as admin with only Post Messages.
const addChannelLink = env => `https://t.me/${botUsername(env)}?startchannel&admin=post_messages`;
const tenantLabel = t => t ? (t.title || (t.username ? '@' + t.username : t.chat_id)) : '';
const cleanTemplate = (v, max) => String(v || '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const tenantGuide = tenant => cleanTemplate(tenant?.submit_guide, 1500);
const tenantFooter = (env, tenant) => cleanTemplate(tenant?.footer_text, 500) ||
  (!tenant || isLegacy(env, tenant) ? cleanTemplate(env.FOOTER_TEXT, 500) : '');
// External tenant without a custom footer gets one plain-text submission
// entry line carrying its referral source (no button). A custom footer
// replaces it entirely; the home channel keeps its own footer.
const defaultFooterLine = (env, tenant) =>
  tenant && tenant.id && !isLegacy(env, tenant) && !cleanTemplate(tenant.footer_text, 500)
    ? `投稿：https://t.me/${botUsername(env)}?start=ch_${tenant.id}` : '';
function guideBlock(env, tenant) {
  const guide = tenantGuide(tenant);
  return guide ? `\n\n投稿要求：\n${guide}` : '';
}
async function setUserTarget(env, userId, tenantId) {
  if (!userId || !tenantId) return;
  await env.DB.prepare('INSERT INTO user_prefs(user_id,tenant_id,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET tenant_id=excluded.tenant_id,updated_at=excluded.updated_at')
    .bind(userId, tenantId, now()).run();
}

// Referral sources: t.me/<bot>?start=<source>. Convention: ch_<tenantId>
// (a tenant channel's published-post footer), dir_<directory>, gh_readme,
// channel (home channel), chat (discussion group), or any short custom tag.
// Telegram limits the start parameter to 64 chars of A-Za-z0-9_-; anything
// else is treated as no source, never an error for the user.
const validSource = v => /^[A-Za-z0-9_-]{1,64}$/.test(String(v || '')) ? String(v) : null;
async function recordReferral(env, userId, source, tenantId) {
  if (!userId || !source) return;
  try {
    const seen = await env.DB.prepare(
      'SELECT 1 x FROM referral_events WHERE user_id=? LIMIT 1').bind(userId).first();
    const submitted = seen ? null : await env.DB.prepare(
      'SELECT 1 x FROM submissions WHERE user_id=? LIMIT 1').bind(userId).first();
    await env.DB.prepare(
      'INSERT INTO referral_events(user_id,source,tenant_id,is_new_user,created_at) VALUES(?,?,?,?,?)')
      .bind(userId, source, tenantId || null, (!seen && !submitted) ? 1 : 0, now()).run();
  } catch (e) { console.log('referral record failed', e?.message || e); }
}
// Unified entry buttons on every /start welcome. The add-to-channel entry
// reuses the existing howto flow; no forced follow, no broadcast.
const entryRows = env => [
  [{ text: '频道 ' + (env.CHANNEL_ID || '@yourchannel'),
     url: 'https://t.me/' + (env.CHANNEL_ID || '@yourchannel').replace(/^@/, '') },
   { text: '投稿说明', callback_data: 'submitguide' }],
  [{ text: '给我的频道接入投稿', callback_data: 'howto' }],
];

let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = (async () => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS tenants (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL UNIQUE,
      username TEXT, title TEXT, added_by INTEGER, submit_guide TEXT, footer_text TEXT,
      active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER)`)
      .run();
    try { await env.DB.prepare('ALTER TABLE tenants ADD COLUMN submit_guide TEXT').run(); } catch {}
    try { await env.DB.prepare('ALTER TABLE tenants ADD COLUMN footer_text TEXT').run(); } catch {}
    await env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_tenants_username ON tenants(username) WHERE username IS NOT NULL').run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS user_prefs (
      user_id INTEGER PRIMARY KEY, tenant_id INTEGER, updated_at INTEGER NOT NULL)`).run();
    try { await env.DB.prepare('ALTER TABLE submissions ADD COLUMN tenant_id INTEGER').run(); } catch {}
    try { await env.DB.prepare('ALTER TABLE submissions ADD COLUMN source_message_id INTEGER').run(); } catch {}
    try { await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_sub_source ON submissions(user_id, source_message_id)').run(); } catch {}
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS message_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      submission_id INTEGER, tenant_id INTEGER, created_at INTEGER NOT NULL)`).run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_msglog_user_time ON message_log(user_id, created_at)').run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS referral_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL,
      source TEXT NOT NULL, tenant_id INTEGER,
      is_new_user INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`).run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_ref_source_time ON referral_events(source, created_at)').run();
    await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_ref_user ON referral_events(user_id)').run();
    const cols = await env.DB.prepare('PRAGMA table_info(banned_users)').all();
    if (!(cols.results || []).some(c => c.name === 'tenant_id')) {
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS banned_users_new (
        tenant_id INTEGER NOT NULL DEFAULT 1, user_id INTEGER NOT NULL, banned_at INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, user_id))`).run();
      await env.DB.prepare('INSERT OR IGNORE INTO banned_users_new(tenant_id,user_id,banned_at) SELECT 1,user_id,banned_at FROM banned_users').run();
      await env.DB.prepare('DROP TABLE banned_users').run();
      await env.DB.prepare('ALTER TABLE banned_users_new RENAME TO banned_users').run();
    }
    const home = env.CHANNEL_ID || '@yourchannel';
    await env.DB.prepare(
      'INSERT OR IGNORE INTO tenants(chat_id,username,title,active,created_at) VALUES(?,?,?,?,?)')
      .bind(home, home.replace(/^@/, ''), 'Home channel', 1, now()).run();
    await env.DB.prepare(
      `UPDATE submissions SET tenant_id=(SELECT id FROM tenants WHERE chat_id=? OR username=?)
       WHERE tenant_id IS NULL`).bind(home, home.replace(/^@/, '')).run();
  })().catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}
async function getTenant(env, id) {
  if (!id) return null;
  return env.DB.prepare('SELECT * FROM tenants WHERE id=?').bind(id).first();
}
async function legacyTenant(env) {
  const home = env.CHANNEL_ID || '@yourchannel';
  return env.DB.prepare('SELECT * FROM tenants WHERE chat_id=? OR username=? ORDER BY id ASC LIMIT 1')
    .bind(home, home.replace(/^@/, '')).first();
}
const isLegacy = (env, tenant) => !!tenant &&
  (tenant.chat_id === (env.CHANNEL_ID || '@yourchannel') ||
   tenant.username === (env.CHANNEL_ID || '@yourchannel').replace(/^@/, ''));
async function tenantAdminIds(env, tenant) {
  const ids = new Set(isLegacy(env, tenant) ? owners(env) : []);
  const j = await tg(env, 'getChatAdministrators', { chat_id: tenant.chat_id });
  if (j.ok) for (const m of j.result || [])
    if (m.user && !m.user.is_bot) ids.add(m.user.id);
  return [...ids].slice(0, 10);
}
async function isTenantAdmin(env, tenant, userId) {
  if (!tenant) return false;
  if (isLegacy(env, tenant) && owners(env).includes(userId)) return true;
  const j = await tg(env, 'getChatMember', { chat_id: tenant.chat_id, user_id: userId });
  return !!j.ok && ['creator', 'administrator'].includes(j.result?.status);
}
async function userTenants(env, userId) {
  const { results } = await env.DB.prepare(
    'SELECT * FROM tenants WHERE active=1 ORDER BY id ASC LIMIT 50').all();
  const checks = await Promise.all(results.map(async t =>
    (t.added_by === userId || await isTenantAdmin(env, t, userId)) ? t : null));
  return checks.filter(Boolean);
}
const SUB_COLS = `s.*, t.title AS tenant_title, t.username AS tenant_username, t.chat_id AS tenant_chat_id`;
const SUB_JOIN = `FROM submissions s LEFT JOIN tenants t ON t.id=s.tenant_id`;

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.log('tg error', method, j.error_code, j.description);
  return j;
}
const NO_PREVIEW = { is_disabled: true };
const send = (env, chat_id, text) => tg(env, 'sendMessage', { chat_id, text, link_preview_options: NO_PREVIEW });
// Review Mini App menu button: only for owners / channel admins, never for
// plain submitters. Needs PUBLIC_BASE_URL (a stable HTTPS origin, e.g. a
// custom domain); without it, fall back to the commands menu so self-hosted
// deployments without a domain keep working.
const publicBaseUrl = env => String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const reviewMenuButton = env => publicBaseUrl(env)
  ? { type: 'web_app', text: '审核', web_app: { url: publicBaseUrl(env) + '/admin' } }
  : { type: 'commands' };
async function setReviewMenu(env, userId) {
  if (!userId) return null;
  try { return await tg(env, 'setChatMenuButton', { chat_id: userId, menu_button: reviewMenuButton(env) }); }
  catch { return null; }
}

const REJECT_REASONS=['不相关','广告推广','信息不全','已有同类','其他'];
function normalizeTags(raw){
  const out=[];
  for(const part of String(raw||'').split(/[,，\s]+/)){
    const t=part.trim().replace(/^#+/,'');
    if(!t||t.length>30) continue;
    const tag='#'+t;
    if(!out.includes(tag)) out.push(tag);
    if(out.length>=8) break;
  }
  return out.join(' ');
}
function extractTags(text){
  return normalizeTags((String(text||'').match(/#[\p{L}\p{N}_-]+/gu)||[]).join(' '));
}
function validButtonUrl(u){
  u=String(u||'').trim();
  return /^https?:\/\/[^\s]+$/i.test(u) && u.length<=512 ? u : null;
}
function postButtons(env,sub,tenant){
  // Only an explicitly set custom button is attached; no default submit
  // button (the footer text already carries the submission entry).
  const url=validButtonUrl(sub.button_url), text=String(sub.button_text||'').trim().slice(0,64);
  return url?{inline_keyboard:[[{text:text||'打开链接',url}]]}:undefined;
}
function publishText(env,sub,tenant){
  let t=(sub.edited_text||sub.text||'').trim();
  const tags=normalizeTags(sub.tags);
  const missing=tags?tags.split(' ').filter(tag=>!t.includes(tag)):[];
  if(missing.length) t+=(t?'\n\n':'')+missing.join(' ');
  if(!sub.anonymous && sub.username) t+=`\n\n投稿：@${sub.username}`;
  const footer=tenantFooter(env,tenant);
  if(footer && !t.includes(footer)) t+=(t?'\n\n':'')+footer;
  else {
    const line=defaultFooterLine(env,tenant);
    if(line && !t.includes(line)) t+=(t?'\n\n':'')+line;
  }
  return t;
}
const mediaList=sub=>{try{const a=JSON.parse(sub.media_json||'[]');if(Array.isArray(a)&&a.length)return a}catch{} return sub.media_file_id?[{type:sub.media_type,file_id:sub.media_file_id}]:[]};
function extractMedia(msg) {
  return msg.photo ? { type:'photo', file_id: msg.photo[msg.photo.length-1].file_id }
    : msg.video ? { type:'video', file_id: msg.video.file_id }
    : msg.animation ? { type:'animation', file_id: msg.animation.file_id }
    : msg.document ? { type:'document', file_id: msg.document.file_id } : null;
}
async function fingerprintFor(text, medias) {
  const ids = (medias || []).map(m => m.file_id).filter(Boolean);
  return sha256Hex((ids.length ? ids.join('|') + '|' : '') + String(text || '').toLowerCase().replace(/\s+/g, ' '));
}
async function publish(env, sub) {
  const tenant = sub.tenant_id ? await getTenant(env, sub.tenant_id) : await legacyTenant(env);
  const chat_id = tenant?.chat_id || sub.channel_id || channels(env)[0];
  const caption = publishText(env,sub,tenant);
  const reply_markup = postButtons(env,sub,tenant);
  let j;
  const medias=mediaList(sub);
  if (medias.length>1) {
    const group=medias.slice(0,10).map((m,i)=>({type:m.type==='animation'?'document':m.type,media:m.file_id,...(i===0&&caption.length<=1024?{caption}:{})}));
    j=await tg(env,'sendMediaGroup',{chat_id,media:group});
    if(j.ok&&caption.length>1024) await tg(env,'sendMessage',{chat_id,text:caption,reply_markup,link_preview_options:NO_PREVIEW});
    else if(j.ok&&reply_markup){
      // sendMediaGroup has no reply_markup; attach buttons by editing first caption, fall back to a button message.
      const first=j.result[0];
      const e=await tg(env,'editMessageCaption',{chat_id,message_id:first.message_id,caption:caption||undefined,reply_markup});
      if(!e.ok) await tg(env,'sendMessage',{chat_id,text:'链接：',reply_markup,link_preview_options:NO_PREVIEW});
    }
    if(j.ok) j={ok:true,result:j.result[0]};
  } else if (sub.media_type && sub.media_file_id) {
    const method = { photo:'sendPhoto', video:'sendVideo', document:'sendDocument', animation:'sendAnimation' }[sub.media_type] || 'sendDocument';
    const key = { photo:'photo', video:'video', document:'document', animation:'animation' }[sub.media_type] || 'document';
    if (caption.length <= 1024) {
      j = await tg(env, method, { chat_id, [key]: sub.media_file_id, caption: caption || undefined, reply_markup });
    } else {
      j = await tg(env, method, { chat_id, [key]: sub.media_file_id });
      if (j.ok) await tg(env, 'sendMessage', { chat_id, text: caption, reply_markup, link_preview_options: NO_PREVIEW });
    }
  } else {
    j = await tg(env, 'sendMessage', { chat_id, text: caption, reply_markup, link_preview_options: NO_PREVIEW });
  }
  if (j.ok) {
    await env.DB.prepare("UPDATE submissions SET status='published', published_at=?, message_id=?, publish_error=NULL WHERE id=?")
      .bind(now(), j.result.message_id, sub.id).run();
    await send(env, sub.user_id, `你的投稿已发布到 ${tenantLabel(tenant) || chat_id}。`);
    return { ok:true };
  }
  const err=j.description||('Telegram error '+(j.error_code||'unknown'));
  if (j.error_code === 429 && j.parameters?.retry_after) {
    await env.DB.prepare("UPDATE submissions SET status='scheduled', scheduled_at=?, publish_error=? WHERE id=?")
      .bind(now() + j.parameters.retry_after + 5, err, sub.id).run();
    return { ok:false, error:err, retryAfter:j.parameters.retry_after };
  }
  await env.DB.prepare("UPDATE submissions SET status='failed', publish_error=?, retry_count=COALESCE(retry_count,0)+1, reviewed_at=? WHERE id=?")
    .bind(err, now(), sub.id).run();
  const admins = tenant ? await tenantAdminIds(env, tenant) : owners(env);
  for (const oid of admins) await send(env, oid, `投稿 #${sub.id} 发布失败：${err}\n发 /review 可重试。`);
  return { ok:false, error:err };
}

function reviewButtons(sub) {
  if (sub.status === 'failed')
    return { inline_keyboard: [[
      { text: '🔁 重试发布', callback_data: `pub:${sub.id}` },
      { text: '❌ 拒绝', callback_data: `rej:${sub.id}` }]] };
  return { inline_keyboard: [
    [{ text: '✅ 直接发布', callback_data: `pub:${sub.id}` },
     { text: '🕐 1小时后发', callback_data: `sch:${sub.id}` }],
    [{ text: '❌ 拒绝', callback_data: `rej:${sub.id}` },
     { text: '🚫 拉黑投稿人', callback_data: `ban:${sub.id}` }]] };
}
async function sendReviewCard(env, chatId, sub) {
  const medias = mediaList(sub);
  if (medias.length > 1) {
    await tg(env, 'sendMediaGroup', { chat_id: chatId,
      media: medias.slice(0, 10).map(m => ({ type: m.type === 'animation' ? 'document' : m.type, media: m.file_id })) });
  } else if (medias.length === 1) {
    const m = medias[0];
    const method = { photo:'sendPhoto', video:'sendVideo', document:'sendDocument', animation:'sendAnimation' }[m.type] || 'sendDocument';
    const key = { photo:'photo', video:'video', document:'document', animation:'animation' }[m.type] || 'document';
    await tg(env, method, { chat_id: chatId, [key]: m.file_id });
  }
  const when = new Date(sub.created_at * 1000).toLocaleString('zh-CN',
    { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const head = `投稿 #${sub.id} · ${sub.status === 'failed' ? '发布失败' : '待审'} · ${sub.tenant_title || (sub.tenant_username ? '@' + sub.tenant_username : sub.channel_id || '')}\n` +
    `投稿人：${sub.username ? '@' + sub.username : sub.user_id} · ${sub.anonymous ? '匿名' : '署名'} · ${when}` +
    (sub.tags ? `\n标签：${sub.tags}` : '') +
    (sub.publish_error ? `\n失败原因：${sub.publish_error}` : '');
  const body = (sub.edited_text || sub.text || '').trim();
  const text = (head + '\n\n' + (body || '（无文字，见上方媒体）')).slice(0, 4000);
  return tg(env, 'sendMessage', { chat_id: chatId, text, link_preview_options: NO_PREVIEW,
    reply_markup: reviewButtons(sub) });
}
const NO_CHANNEL_MSG = '你还没有接入频道。\n点下面选你的频道，把 bot 加为管理员（只要发帖权限），加好我会私聊你投稿链接。\n已经加了但没显示，发 /connect @你的频道用户名。';
const sendNoChannel = (env, chatId) => tg(env, 'sendMessage', { chat_id: chatId, text: NO_CHANNEL_MSG,
  link_preview_options: NO_PREVIEW,
  reply_markup: { inline_keyboard: [[{ text: '选我的频道，添加 bot', url: addChannelLink(env) }]] } });
async function sendReviewList(env, chatId, userId) {
  const tenants = await userTenants(env, userId);
  if (!tenants.length) return sendNoChannel(env, chatId);
  await setReviewMenu(env, userId);
  const ids = tenants.map(t => t.id);
  const { results } = await env.DB.prepare(
    `SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.status IN ('pending','failed') AND s.tenant_id IN (${ids.map(() => '?').join(',')})
     ORDER BY s.id ASC LIMIT 10`).bind(...ids).all();
  if (!results.length) return send(env, chatId, '没有待审投稿。');
  await send(env, chatId, `待处理 ${results.length} 条，逐条点按钮：`);
  for (const sub of results) await sendReviewCard(env, chatId, sub);
}

// Chat equivalents of the Mini App records/stats tabs (Mini App unreachable).
const STATUS_LABEL = { pending:'待审', approved:'已批准', scheduled:'已排期', published:'已发布',
  rejected:'未选中', failed:'发布失败', cancelled:'已取消', withdrawn:'已撤回' };
const fmtTime = t => t ? new Date(t * 1000).toLocaleString('zh-CN',
  { timeZone:'Asia/Shanghai', month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' }) : '';
function subRecordLine(r) {
  const at = r.status === 'published' ? r.published_at
    : r.status === 'scheduled' ? r.scheduled_at : (r.reviewed_at || r.created_at);
  let line = `#${r.id} ${STATUS_LABEL[r.status] || r.status} · ${r.tenant_title || (r.tenant_username ? '@'+r.tenant_username : r.channel_id || '')} · ${fmtTime(at)}`;
  line += `\n  投稿人：${r.username ? '@' + r.username : r.user_id} · ${r.anonymous ? '匿名' : '署名'}`;
  if (r.tags) line += ` · ${r.tags}`;
  if (r.status === 'scheduled' && r.scheduled_at) line += `\n  ${fmtTime(r.scheduled_at)} 发布`;
  if (r.status === 'rejected' && r.reject_reason) line += `\n  原因：${r.reject_reason}`;
  if (r.status === 'failed' && r.publish_error) line += `\n  失败：${r.publish_error}`;
  const preview = String(r.edited_text || r.text || '').replace(/\s+/g, ' ').slice(0, 60);
  if (preview) line += `\n  ${preview}`;
  else if (r.media_type) line += `\n  （${{photo:'图片',video:'视频',document:'文件',animation:'动图'}[r.media_type] || '媒体'}投稿）`;
  return line;
}
async function sendHistory(env, chatId, userId, arg) {
  const tenants = await userTenants(env, userId);
  if (!tenants.length) return sendNoChannel(env, chatId);
  const ids = tenants.map(t => t.id);
  const limit = Math.min(20, Math.max(1, Number(arg) || 10));
  const { results } = await env.DB.prepare(
    `SELECT ${SUB_COLS} ${SUB_JOIN}
     WHERE s.status IN ('published','rejected','scheduled','failed','cancelled','withdrawn','approved')
       AND s.tenant_id IN (${ids.map(() => '?').join(',')})
     ORDER BY COALESCE(s.published_at,s.reviewed_at,s.scheduled_at,s.created_at) DESC, s.id DESC LIMIT ?`)
    .bind(...ids, limit).all();
  if (!results.length) return send(env, chatId, '暂无审核记录。');
  return send(env, chatId,
    `审核记录（最近 ${results.length} 条，/history 20 看更多）：\n\n` + results.map(subRecordLine).join('\n\n'));
}
async function sendScheduled(env, chatId, userId) {
  const tenants = await userTenants(env, userId);
  if (!tenants.length) return sendNoChannel(env, chatId);
  const ids = tenants.map(t => t.id);
  const { results } = await env.DB.prepare(
    `SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.status='scheduled' AND s.tenant_id IN (${ids.map(() => '?').join(',')})
     ORDER BY s.scheduled_at ASC LIMIT 20`).bind(...ids).all();
  if (!results.length) return send(env, chatId, '暂无排期投稿。');
  return send(env, chatId, `排期中 ${results.length} 条：\n\n` + results.map(subRecordLine).join('\n\n'));
}
async function sendBanned(env, chatId, userId) {
  const tenants = await userTenants(env, userId);
  if (!tenants.length) return sendNoChannel(env, chatId);
  const ids = tenants.map(t => t.id);
  const { results } = await env.DB.prepare(
    `SELECT b.user_id,b.banned_at,t.title tenant_title,t.username tenant_username
     FROM banned_users b LEFT JOIN tenants t ON t.id=b.tenant_id
     WHERE b.tenant_id IN (${ids.map(() => '?').join(',')}) ORDER BY b.banned_at DESC LIMIT 50`)
    .bind(...ids).all();
  if (!results.length) return send(env, chatId, '黑名单为空。');
  return send(env, chatId, `黑名单 ${results.length} 人：\n` +
    results.map(r => `${r.user_id} · ${r.tenant_title || r.tenant_username || ''} · ${fmtTime(r.banned_at)}`).join('\n'));
}
// Per-channel submission guide and footer template. Admins set them in chat:
// /setguide 投稿要求...  /setfooter 底部内容...
// With several channels, prefix the content with @channel (or t<id>).
const TEMPLATE_KINDS = {
  guide: { column: 'submit_guide', label: '投稿说明', max: 1500,
    usage: '/setguide 投稿要求（可多行）',
    example: '/setguide\n①标题粗体\n②每个段落空一行\n③底部带频道和投稿入口',
    effect: '投稿人从专属链接进来、或切换到这个频道时，会先看到这段要求。' },
  footer: { column: 'footer_text', label: '页脚模板', max: 500,
    usage: '/setfooter 发布时自动加在底部的文字（可多行）',
    example: '/setfooter\n标签：#工具\n频道：@yourchannel\n投稿：@your_submit_bot',
    effect: '审核发布时自动加在投稿底部；投稿人已经带了相同内容时不重复添加。' },
};
function splitTenantSelector(tenants, argText) {
  const text = String(argText || '').trim();
  const m = /^(@[A-Za-z0-9_]{3,}|t\d+|#\d+)(?:\s+|$)/.exec(text);
  if (!m) return { tenant: null, content: text };
  const key = m[1].toLowerCase();
  const tenant = tenants.find(t =>
    (key.startsWith('@') && t.username && '@' + t.username.toLowerCase() === key) ||
    ((key.startsWith('t') || key.startsWith('#')) && t.id === Number(key.slice(1))));
  return tenant ? { tenant, content: text.slice(m[0].length).trim() }
    : { tenant: null, content: text };
}
async function handleTemplateCommand(env, chatId, userId, kind, argText, clear = false) {
  const spec = TEMPLATE_KINDS[kind];
  const tenants = await userTenants(env, userId);
  if (!tenants.length) return sendNoChannel(env, chatId);
  const picked = splitTenantSelector(tenants, argText);
  const tenant = picked.tenant || (tenants.length === 1 ? tenants[0] : null);
  if (!tenant) {
    if (!clear && !String(argText || '').trim()) {
      const lines = tenants.map(t => {
        const value = cleanTemplate(t[spec.column], spec.max) ||
          (kind === 'footer' ? (tenantFooter(env, t) || defaultFooterLine(env, t) + '（默认，未自定义）') : '');
        return `「${tenantLabel(t)}」${t.username ? ' @' + t.username : ' t' + t.id}\n${value || '（未设置）'}`;
      });
      return send(env, chatId, `${spec.label}：\n\n${lines.join('\n\n')}\n\n设置：${spec.usage}\n多个频道时在内容前加 @频道用户名。`);
    }
    return send(env, chatId,
      `你管理多个频道，先指定频道：\n${tenants.map(t => `「${tenantLabel(t)}」${t.username ? '@' + t.username : 't' + t.id}`).join('\n')}\n\n例如：${spec.usage.split(' ')[0]} ${tenants[0].username ? '@' + tenants[0].username : 't' + tenants[0].id} 内容`);
  }
  if (clear) {
    if (picked.content) return send(env, chatId, `用法：/clear${kind}${tenants.length > 1 ? ' @频道用户名' : ''}`);
    await env.DB.prepare(`UPDATE tenants SET ${spec.column}=NULL,updated_at=? WHERE id=?`)
      .bind(now(), tenant.id).run();
    const fallback = kind === 'footer' && isLegacy(env, tenant) && tenantFooter(env, tenant)
      ? '\n主频道仍会使用系统默认页脚。' : '';
    return send(env, chatId, `「${tenantLabel(tenant)}」的${spec.label}已清除。${fallback}`);
  }
  const content = cleanTemplate(picked.content, spec.max + 1);
  if (!content) {
    const value = cleanTemplate(tenant[spec.column], spec.max) ||
      (kind === 'footer' ? (tenantFooter(env, tenant) || defaultFooterLine(env, tenant) + '（默认，未自定义，/setfooter 可改）') : '');
    return send(env, chatId,
      `「${tenantLabel(tenant)}」当前${spec.label}：\n${value || '（未设置）'}\n\n设置方法：\n${spec.example}\n\n清除：/clear${kind}`);
  }
  if (content.length > spec.max)
    return send(env, chatId, `${spec.label}太长了，控制在 ${spec.max} 字内。`);
  await env.DB.prepare(`UPDATE tenants SET ${spec.column}=?,updated_at=? WHERE id=?`)
    .bind(content, now(), tenant.id).run();
  return send(env, chatId,
    `「${tenantLabel(tenant)}」${spec.label}已保存：\n\n${content}\n\n${spec.effect}`);
}
async function sendStats(env, chatId, userId) {
  const tenants = await userTenants(env, userId);
  if (!tenants.length) return sendNoChannel(env, chatId);
  const ids = tenants.map(t => t.id), ph = ids.map(() => '?').join(',');
  const row = await env.DB.prepare(`SELECT COUNT(*) total, COUNT(DISTINCT user_id) users,
    SUM(status='pending') pending, SUM(status='published') published, SUM(status='rejected') rejected,
    SUM(status='scheduled') scheduled, SUM(status='failed') failed,
    SUM(status='cancelled') cancelled, SUM(status='withdrawn') withdrawn,
    SUM(created_at>?) last24h, SUM(created_at>?) last7d FROM submissions WHERE tenant_id IN (${ph})`)
    .bind(now() - 86400, now() - 7 * 86400, ...ids).first();
  const banned = await env.DB.prepare(
    `SELECT COUNT(*) c FROM banned_users WHERE tenant_id IN (${ph})`).bind(...ids).first();
  const snapRows = [];
  for (const t of tenants) {
    const snap = await env.DB.prepare(
      'SELECT count,taken_at FROM subscriber_snapshots WHERE channel_id=? ORDER BY taken_at DESC LIMIT 1')
      .bind(t.chat_id).first();
    const snap7 = await env.DB.prepare(
      'SELECT count FROM subscriber_snapshots WHERE channel_id=? AND taken_at<=? ORDER BY taken_at DESC LIMIT 1')
      .bind(t.chat_id, now() - 7 * 86400).first();
    if (snap) snapRows.push({ t, snap, snap7 });
  }
  const { results: tagRows } = await env.DB.prepare(
    `SELECT tags FROM submissions WHERE tags IS NOT NULL AND tags<>'' AND tenant_id IN (${ph}) ORDER BY id DESC LIMIT 500`)
    .bind(...ids).all();
  const tagCount = {};
  for (const r of tagRows) for (const t of normalizeTags(r.tags).split(' ').filter(Boolean))
    tagCount[t] = (tagCount[t] || 0) + 1;
  const tags = Object.entries(tagCount).sort((a, b) => b[1] - a[1]).slice(0, 10);
  const published = row.published || 0, rejected = row.rejected || 0, decided = published + rejected;
  const lines = [
    '统计',
    `投稿总数：${row.total || 0}（投稿人 ${row.users || 0}）`,
    `待审 ${row.pending || 0} · 已发布 ${published} · 未选中 ${rejected} · 排期 ${row.scheduled || 0} · 失败 ${row.failed || 0}`,
    `已取消 ${row.cancelled || 0} · 已撤回 ${row.withdrawn || 0} · 黑名单 ${banned?.c || 0}`,
    `通过率：${decided ? Math.round(published / decided * 100) + '%（发布/发布+拒绝）' : '暂无已决投稿'}`,
    `近 24 小时投稿 ${row.last24h || 0} · 近 7 天 ${row.last7d || 0}`,
  ];
  for (const { t, snap, snap7 } of snapRows)
    lines.push(`${tenantLabel(t)} 订阅：${snap.count}（${fmtTime(snap.taken_at)} 快照` +
      (snap7 ? `，7 天前 ${snap7.count}，${snap.count - snap7.count >= 0 ? '+' : ''}${snap.count - snap7.count}` : '') + '）');
  if (tags.length) lines.push('标签 Top：' + tags.map(([t, c]) => `${t}×${c}`).join(' '));
  lines.push('', '/review 待审 · /history 记录 · /scheduled 排期 · /banned 黑名单');
  return send(env, chatId, lines.join('\n'));
}

// Owner-only referral stats: last 30 days by source. Other users get a
// plain refusal, no data leaks.
async function sendSources(env, chatId, userId) {
  if (!owners(env).includes(userId)) return send(env, chatId, '仅管理员可用。');
  const since = now() - 30 * 86400;
  const first = await env.DB.prepare('SELECT MIN(created_at) m FROM referral_events').first();
  const { results } = await env.DB.prepare(
    `SELECT source, COUNT(*) starts, SUM(is_new_user) new_users, COUNT(DISTINCT user_id) users
     FROM referral_events WHERE created_at>=? GROUP BY source ORDER BY starts DESC, source ASC LIMIT 30`)
    .bind(since).all();
  const fmtDate = t => new Date(t * 1000).toLocaleDateString('zh-CN',
    { timeZone: 'Asia/Shanghai', year: 'numeric', month: 'numeric', day: 'numeric' });
  const head = `来源统计（近 30 天）\n统计起始日：${first?.m ? fmtDate(first.m) : '暂无记录'}`;
  if (!results.length) return send(env, chatId, head + '\n\n近 30 天没有带来源参数的启动。');
  const lines = results.map(r =>
    `${r.source}：启动 ${r.starts} · 新用户 ${r.new_users || 0} · 去重用户 ${r.users}`);
  const total = results.reduce((a, r) => a + r.starts, 0);
  const totalNew = results.reduce((a, r) => a + (r.new_users || 0), 0);
  return send(env, chatId, head + `\n合计：启动 ${total} · 新用户 ${totalNew}\n\n` + lines.join('\n'));
}

// --- Submitter-side edit / message / stats ---
// A submission can be edited by its submitter only while it is pending and
// the reviewer has not rewritten it (edited_text empty). Editing the
// original Telegram message syncs through edited_message updates; /edit
// does the same from a command. /msg forwards a note to that tenant's
// admins (one-way: admins have no reply channel back through the bot).
function editBlockReason(sub) {
  if (sub.status !== 'pending') {
    const why = { scheduled:'已经排期了', published:'已经发布了', rejected:'已经处理完了，这次没选中',
      withdrawn:'已经撤回了', approved:'已经通过审核了', failed:'发布失败，等管理员处理',
      cancelled:'已经取消了' }[sub.status] || '已经处理完了';
    return `投稿 #${sub.id} ${why}，不能再改。`;
  }
  if (String(sub.edited_text || '').trim())
    return `投稿 #${sub.id} 审核员已经改过稿了，你这边再改不会生效。有要补充的发 /msg ${sub.id} 内容。`;
  return null;
}
async function freshSub(env, id) {
  return env.DB.prepare(`SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.id=?`).bind(id).first();
}
async function findOwnBySource(env, userId, sourceMessageId) {
  if (!sourceMessageId) return null;
  const direct = await env.DB.prepare(
    `SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.user_id=? AND s.source_message_id=? ORDER BY s.id DESC LIMIT 1`)
    .bind(userId, sourceMessageId).first();
  if (direct) return direct;
  // Media groups: each item keeps its own source_message_id in media_json.
  const { results } = await env.DB.prepare(
    `SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.user_id=? AND s.media_group_id IS NOT NULL ORDER BY s.id DESC LIMIT 100`)
    .bind(userId).all();
  return results.find(r => mediaList(r).some(m => m.source_message_id === sourceMessageId)) || null;
}
function subPreview(sub) {
  const where = sub.tenant_title || (sub.tenant_username ? '@' + sub.tenant_username : sub.channel_id || '');
  const lines = [`投稿 #${sub.id} · ${STATUS_LABEL[sub.status] || sub.status} · 投到 ${where}`];
  const body = String(sub.edited_text || sub.text || '').trim();
  lines.push('', body || '（无文字）');
  const medias = mediaList(sub);
  if (medias.length) lines.push('', `带 ${medias.length} 个媒体（${medias.map(m =>
    ({photo:'图片',video:'视频',document:'文件',animation:'动图'}[m.type] || '媒体')).join('、')}）`);
  if (sub.tags) lines.push(`标签：${sub.tags}`);
  const blocked = editBlockReason(sub);
  lines.push('', blocked || '待审中，可以改：直接编辑原投稿消息，或回复它发 /edit 新内容。');
  return lines.join('\n');
}
// Apply a submitter edit. media (when given) replaces the item that came
// from sourceMessageId; for a single-media post that is the only item.
async function applySubmitterEdit(env, sub, { text, media, sourceMessageId }) {
  let medias = mediaList(sub);
  if (media) {
    const item = { type: media.type, file_id: media.file_id, source_message_id: sourceMessageId || sub.source_message_id };
    const idx = medias.findIndex(m => m.source_message_id && m.source_message_id === sourceMessageId);
    if (idx >= 0) medias[idx] = item;
    else if (medias.length <= 1) medias = [item];
    else if (sourceMessageId && sourceMessageId === sub.source_message_id) medias[0] = item;
    else return { ok:false, error:'这组媒体里对不上你编辑的那一条，改动没有同步。发 /edit ' + sub.id + ' 新内容 可以改文字。' };
  }
  const fp = await fingerprintFor(text, medias);
  await env.DB.prepare(
    `UPDATE submissions SET text=?,tags=?,media_type=?,media_file_id=?,media_json=?,fingerprint=? WHERE id=?`)
    .bind(text, extractTags(text) || null,
      medias[0]?.type || null, medias[0]?.file_id || null,
      medias.length ? JSON.stringify(medias) : null, fp, sub.id).run();
  return { ok:true, fresh: await freshSub(env, sub.id) };
}
async function notifyAdminsUpdated(env, fresh) {
  const tenant = fresh.tenant_id ? await getTenant(env, fresh.tenant_id) : await legacyTenant(env);
  if (!tenant) return;
  for (const oid of await tenantAdminIds(env, tenant)) {
    await send(env, oid, `投稿 #${fresh.id} 投稿人刚改了内容，下面是新版，旧审核卡不用管。`);
    await sendReviewCard(env, oid, fresh);
  }
}
async function handleEditedMessage(env, msg) {
  if (!msg || msg.chat?.type !== 'private' || !msg.from?.id) return;
  const sub = await findOwnBySource(env, msg.from.id, msg.message_id);
  if (!sub) return; // not a submission (or submitted before source ids existed)
  const blocked = editBlockReason(sub);
  if (blocked) return send(env, msg.chat.id, blocked + '这次编辑没有同步。');
  let text = (msg.text || msg.caption || '').trim();
  const media = extractMedia(msg);
  // In a media group the caption usually sits on one item; editing another
  // item arrives with an empty caption and must not wipe the group text.
  if (!text && sub.media_group_id && msg.message_id !== sub.source_message_id) text = sub.text || '';
  if (text.length > 3500) return send(env, msg.chat.id, '太长了，控制在 3500 字内，这次编辑没有同步。');
  if (!media && !mediaList(sub).length && text.length < 10)
    return send(env, msg.chat.id, '改完太短了，这次编辑没有同步。');
  const r = await applySubmitterEdit(env, sub, { text, media, sourceMessageId: msg.message_id });
  if (!r.ok) return send(env, msg.chat.id, r.error);
  await send(env, msg.chat.id, `已同步到投稿 #${sub.id}，还在待审。`);
  await notifyAdminsUpdated(env, r.fresh);
}
const cmdArg = (text, name) => text.replace(new RegExp('^/' + name + '(?:@[A-Za-z0-9_]+)?\\s*', 'i'), '').trim();
// Resolve the target submission for /edit and /msg: a reply wins, otherwise
// the first token must be the submission number.
async function resolveOwnTarget(env, msg, argText) {
  const replyId = msg.reply_to_message?.message_id;
  if (replyId) {
    const sub = await findOwnBySource(env, msg.from.id, replyId);
    return { sub, content: argText, viaReply: true };
  }
  const m = /^#?(\d+)(?:\s+([\s\S]*))?$/.exec(argText);
  if (!m) return { sub: null, content: argText, viaReply: false };
  const sub = await freshSub(env, Number(m[1]));
  return { sub: sub && sub.user_id === msg.from.id ? sub : null,
    content: (m[2] || '').trim(), viaReply: false, id: Number(m[1]) };
}
async function handleEditCommand(env, msg, text) {
  const chatId = msg.chat.id;
  const { sub, content, viaReply } = await resolveOwnTarget(env, msg, cmdArg(text, 'edit'));
  if (!sub) return send(env, chatId, viaReply
    ? '没找到这条对应的投稿。回复你投给这个 bot 的原消息发 /edit，或者用 /edit 编号 新内容。'
    : '用法：回复你的投稿发 /edit 新内容，或者 /edit 编号 新内容。只发 /edit 是看预览。编号发 /my 查。');
  if (!content) return send(env, chatId, subPreview(sub));
  const blocked = editBlockReason(sub);
  if (blocked) return send(env, chatId, blocked);
  if (content.length > 3500) return send(env, chatId, '太长了，控制在 3500 字内。');
  if (!mediaList(sub).length && content.length < 10) return send(env, chatId, '太短了，写清一点再改。');
  const r = await applySubmitterEdit(env, sub, { text: content, media: null, sourceMessageId: sub.source_message_id });
  if (!r.ok) return send(env, chatId, r.error);
  await notifyAdminsUpdated(env, r.fresh);
  return send(env, chatId, '改好了。\n\n' + subPreview(r.fresh));
}
async function handleMsgCommand(env, msg, text) {
  const chatId = msg.chat.id, userId = msg.from.id;
  const { sub, content, viaReply } = await resolveOwnTarget(env, msg, cmdArg(text, 'msg'));
  if (!sub) return send(env, chatId, viaReply
    ? '没找到这条对应的投稿。回复你投给这个 bot 的原消息发 /msg 内容，或者用 /msg 编号 内容。'
    : '用法：回复你的投稿发 /msg 内容，或者 /msg 编号 内容。只能给自己的投稿留言。');
  if (!content) return send(env, chatId, `想跟审核员说什么？发 /msg ${sub.id} 内容。`);
  if (content.length > 1000) return send(env, chatId, '留言太长了，控制在 1000 字内。');
  const recent = await env.DB.prepare(
    'SELECT COUNT(*) c FROM message_log WHERE user_id=? AND created_at>?')
    .bind(userId, now() - 3600).first();
  if ((recent?.c || 0) >= 5) return send(env, chatId, '留言太频繁了，一小时最多 5 条，稍后再发。');
  const tenant = sub.tenant_id ? await getTenant(env, sub.tenant_id) : await legacyTenant(env);
  const admins = tenant ? await tenantAdminIds(env, tenant) : [];
  if (!admins.length) return send(env, chatId, '没找到这个频道的管理员，留言没发出去，稍后再试。');
  const where = sub.tenant_title || (sub.tenant_username ? '@' + sub.tenant_username : sub.channel_id || '');
  const note = `投稿 #${sub.id} 留言 · 投到 ${where} · ${STATUS_LABEL[sub.status] || sub.status}\n` +
    `投稿人：${msg.from.username ? '@' + msg.from.username : userId}\n\n${content}\n\n` +
    '这条留言没有回复通道，直接回复不会转给投稿人。';
  let delivered = 0;
  for (const oid of admins) { const j = await send(env, oid, note); if (j.ok) delivered++; }
  if (!delivered) return send(env, chatId, '留言没发出去，稍后再试。');
  await env.DB.prepare('INSERT INTO message_log(user_id,submission_id,tenant_id,created_at) VALUES(?,?,?,?)')
    .bind(userId, sub.id, sub.tenant_id || null, now()).run();
  return send(env, chatId, `已转给 ${where} 的管理员，投稿 #${sub.id}。`);
}
async function handleMeCommand(env, chatId, userId) {
  const row = await env.DB.prepare(`SELECT COUNT(*) total,
    SUM(status='pending') pending, SUM(status='published') published,
    SUM(status='rejected') rejected, SUM(status='withdrawn') withdrawn,
    SUM(status='scheduled') scheduled
    FROM submissions WHERE user_id=?`).bind(userId).first();
  if (!row?.total) return send(env, chatId, '你还没投过稿。直接发内容就能投稿。');
  const { results } = await env.DB.prepare(
    `SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.user_id=? ORDER BY s.id DESC LIMIT 3`)
    .bind(userId).all();
  const lines = ['我的投稿统计',
    `总投稿 ${row.total} · 待审 ${row.pending || 0} · 已发布 ${row.published || 0} · 未选中 ${row.rejected || 0} · 已撤回 ${row.withdrawn || 0}` +
    (row.scheduled ? ` · 已排期 ${row.scheduled}` : ''),
    '', '最近 3 条：'];
  for (const r of results) {
    const where = r.tenant_title || (r.tenant_username ? '@' + r.tenant_username : r.channel_id || '');
    const preview = String(r.edited_text || r.text || '').replace(/\s+/g, ' ').slice(0, 40);
    lines.push(`#${r.id} ${STATUS_LABEL[r.status] || r.status} · ${where} · ${fmtTime(r.created_at)}` +
      (preview ? `\n  ${preview}` : ''));
  }
  lines.push('', '/my 看最近 10 条，回复投稿发 /edit 改稿，/msg 编号 内容 给审核员留言。');
  return send(env, chatId, lines.join('\n'));
}

async function handleCallback(env, cq) {
  const rm = /^(pub|sch|rej|ban):(\d+)$/.exec(cq.data || '');
  const rjm = /^rj:(\d+):(\d+)$/.exec(cq.data || '');
  if (rm || rjm) {
    const id = Number((rm || rjm)[rm ? 2 : 1]);
    const sub = await env.DB.prepare(`SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.id=?`).bind(id).first();
    const tenant = sub ? await getTenant(env, sub.tenant_id) : null;
    if (!sub || !(await isTenantAdmin(env, tenant, cq.from.id)))
      return tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '仅该频道管理员可用', show_alert: true });
    if (!sub || !['pending', 'failed'].includes(sub.status))
      return tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '这条已处理', show_alert: true });
    const editCard = note => cq.message && tg(env, 'editMessageText', {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id,
      text: ((cq.message.text || `投稿 #${id}`) + `\n\n—— ${note}`).slice(0, 4000),
      link_preview_options: NO_PREVIEW });
    if (rjm) {
      const reason = REJECT_REASONS[Number(rjm[2])] || '其他';
      await env.DB.prepare("UPDATE submissions SET status='rejected',reject_reason=?,reviewed_at=? WHERE id=?")
        .bind(reason, now(), id).run();
      await send(env, sub.user_id, `这次没选中，谢谢投稿。\n原因：${reason}\n可以补齐信息或换个工具再投，发 /my 可查记录。`);
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '已拒绝' });
      return editCard(`已拒绝（${reason}）`);
    }
    const action = rm[1];
    if (action === 'rej') {
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '选拒绝原因' });
      if (cq.message) await tg(env, 'editMessageReplyMarkup', {
        chat_id: cq.message.chat.id, message_id: cq.message.message_id,
        reply_markup: { inline_keyboard: [
          REJECT_REASONS.slice(0, 3).map((r, i) => ({ text: r, callback_data: `rj:${id}:${i}` })),
          [...REJECT_REASONS.slice(3).map((r, i) => ({ text: r, callback_data: `rj:${id}:${i + 3}` })),
           { text: '↩ 返回', callback_data: `back:${id}` }]] } });
      return;
    }
    if (action === 'ban') {
      if (await isTenantAdmin(env, tenant, sub.user_id))
        return tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '不能拉黑管理员', show_alert: true });
      await env.DB.prepare('INSERT OR IGNORE INTO banned_users(tenant_id,user_id,banned_at) VALUES(?,?,?)')
        .bind(sub.tenant_id, sub.user_id, now()).run();
      await env.DB.prepare("UPDATE submissions SET status='rejected',reviewed_at=? WHERE id=?").bind(now(), id).run();
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '已拉黑并拒绝' });
      return editCard('已拉黑投稿人并拒绝');
    }
    if (action === 'sch') {
      if (sub.status !== 'pending')
        return tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '这条不能排期', show_alert: true });
      await env.DB.prepare("UPDATE submissions SET status='scheduled',scheduled_at=?,reviewed_at=? WHERE id=?")
        .bind(now() + 3600, now(), id).run();
      await send(env, sub.user_id, '投稿通过，已排期发布。');
      await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '已排期，1小时后发' });
      return editCard('已排期，1 小时后发布');
    }
    // pub
    await env.DB.prepare("UPDATE submissions SET status='approved',reviewed_at=? WHERE id=?").bind(now(), id).run();
    const r = await publish(env, sub);
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id,
      text: r.ok ? '已发布' : '发布失败：' + r.error, show_alert: !r.ok });
    return editCard(r.ok ? `已发布到 ${tenantLabel(tenant)}` : `发布失败：${r.error}，发 /review 重试`);
  }
  const bm = /^back:(\d+)$/.exec(cq.data || '');
  if (bm) {
    const sub = await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(Number(bm[1])).first();
    const tenant = sub ? await getTenant(env, sub.tenant_id) : null;
    if (!sub || !(await isTenantAdmin(env, tenant, cq.from.id)))
      return tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, text: '仅该频道管理员可用', show_alert: true });
    await tg(env, 'answerCallbackQuery', { callback_query_id: cq.id });
    if (sub && cq.message) await tg(env, 'editMessageReplyMarkup', {
      chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: reviewButtons(sub) });
    return;
  }
  const wm=/^withdraw:(\d+)$/.exec(cq.data||'');
  if(wm){const id=Number(wm[1]);const sub=await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(id).first();
    if(!sub||sub.user_id!==cq.from.id||!['pending','scheduled'].includes(sub.status))
      return tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'这条不能撤回了',show_alert:true});
    await env.DB.prepare("UPDATE submissions SET status='withdrawn',scheduled_at=NULL,reviewed_at=? WHERE id=?").bind(now(),id).run();
    await tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'已撤回'});
    if(cq.message) await tg(env,'editMessageText',{chat_id:cq.message.chat.id,message_id:cq.message.message_id,text:`编号 #${id} 已撤回。`});
    return;}

  const tm=/^target:(\d+)$/.exec(cq.data||'');
  if (tm) {
    const tenant=await getTenant(env, Number(tm[1]));
    if(!tenant || !tenant.active)
      return tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'这个频道还没接入',show_alert:true});
    await setUserTarget(env, cq.from.id, tenant.id);
    await tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'投稿到 '+tenantLabel(tenant)});
    return send(env, cq.from.id, `好，接下来你的投稿发到「${tenantLabel(tenant)}」，由该频道管理员审核。直接发内容就行。${guideBlock(env, tenant)}`);
  }
  if (cq.data === 'submitguide') {
    await tg(env,'answerCallbackQuery',{callback_query_id:cq.id});
    return send(env, cq.from.id,
      '投稿说明：\n直接把内容发到这个私聊，文字、图片、视频、文件都可以。\n从某个频道的投稿链接进来，默认投到那个频道，由该频道管理员审核。\n署名还是匿名投稿后自己选。/my 查状态，/withdraw 编号 撤回，待审时编辑原消息或 /edit 改稿，/msg 编号 内容 给审核员留言。');
  }
  if (cq.data === 'howto') {
    await tg(env,'answerCallbackQuery',{callback_query_id:cq.id});
    return tg(env, 'sendMessage', { chat_id: cq.from.id,
      text: '用在你自己的频道：\n1. 点下面选你的频道，把 bot 加为管理员，只要发帖权限。\n2. 加好我会私聊你专属投稿链接，放进频道简介或置顶。\n3. 读者点链接投稿，你在这里点按钮审核。\n已经加了但没收到链接，发 /connect @你的频道用户名。',
      link_preview_options: NO_PREVIEW,
      reply_markup: { inline_keyboard: [[{ text: '选我的频道，添加 bot', url: addChannelLink(env) }]] } });
  }
  const m=/^(sign|anon):(\d+)$/.exec(cq.data||'');
  if(!m) return tg(env,'answerCallbackQuery',{callback_query_id:cq.id});
  const anonymous=m[1]==='anon'?1:0, id=Number(m[2]);
  const sub=await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(id).first();
  if(!sub || sub.user_id!==cq.from.id || ['published','rejected','cancelled'].includes(sub.status))
    return tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'这条已处理，不能改了',show_alert:true});
  await env.DB.prepare('UPDATE submissions SET anonymous=? WHERE id=?').bind(anonymous,id).run();
  await tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:anonymous?'已选匿名':'已选署名'});
  if(cq.message) await tg(env,'editMessageText',{chat_id:cq.message.chat.id,message_id:cq.message.message_id,
    text:`收到，编号 #${id}，${anonymous?'匿名发布':'署名发布'}，审核结果会通知你。处理前可改选。`,
    reply_markup:{inline_keyboard:[[{text:(anonymous?'':'✓ ')+'署名发布',callback_data:`sign:${id}`},{text:(anonymous?'✓ ':'')+'匿名发布',callback_data:`anon:${id}`}]]}});
}


async function upsertTenant(env, chat, addedBy) {
  const chatId = String(chat.id), username = chat.username || null, title = chat.title || null;
  let t = await env.DB.prepare('SELECT * FROM tenants WHERE chat_id=?').bind(chatId).first();
  if (!t && username)
    t = await env.DB.prepare('SELECT * FROM tenants WHERE username=?').bind(username).first();
  if (t) {
    await env.DB.prepare(
      'UPDATE tenants SET chat_id=?,username=?,title=?,added_by=COALESCE(added_by,?),active=1,updated_at=? WHERE id=?')
      .bind(chatId, username, title, addedBy || null, now(), t.id).run();
    return getTenant(env, t.id);
  }
  const r = await env.DB.prepare(
    'INSERT INTO tenants(chat_id,username,title,added_by,active,created_at,updated_at) VALUES(?,?,?,?,1,?,?)')
    .bind(chatId, username, title, addedBy || null, now(), now()).run();
  return getTenant(env, r.meta.last_row_id);
}
function tenantWelcome(env, tenant) {
  return `频道「${tenantLabel(tenant)}」已接入投稿。\n\n` +
    `你的专属投稿链接：\n${submitLink(env, tenant)}\n` +
    `把这个链接放进频道简介或置顶，读者点进来发内容，就会到你这里审核。\n\n` +
    `你现在直接发内容，就是测试投到自己频道。想投主频道，发 /start 切换。\n` +
    `审核：有新投稿我会把审核卡发到这个私聊，点按钮发布或拒绝。左下角菜单按钮是审核页，也可以随时发 /review 看待审，/history 看记录，/stats 看统计。\n` +
    `自定义：/setguide 设置投稿格式提醒，投稿人进来先看到；/setfooter 设置发布时自动加的底部模板。发 /guide 或 /footer 查看当前内容。\n` +
    `注意：bot 必须是频道管理员并有发帖权限，被移出或降权后投稿会暂停。`;
}
async function sendTenantWelcome(env, userId, tenant) {
  // The person who just connected a channel tests by sending content here;
  // default their target to their own channel, not the home channel.
  await setUserTarget(env, userId, tenant.id);
  await setReviewMenu(env, userId);
  return tg(env, 'sendMessage', { chat_id: userId, text: tenantWelcome(env, tenant),
    link_preview_options: NO_PREVIEW,
    reply_markup: { inline_keyboard: [[{ text: `测试投稿到「${tenantLabel(tenant)}」`, callback_data: `target:${tenant.id}` }]] } });
}
async function handleMyChatMember(env, upd) {
  const chat = upd.chat;
  if (!chat || chat.type !== 'channel') return;
  const status = upd.new_chat_member?.status;
  if (status === 'administrator') {
    const tenant = await upsertTenant(env, chat, upd.from?.id);
    if (upd.from?.id && !upd.from.is_bot && tenant && !isLegacy(env, tenant))
      await sendTenantWelcome(env, upd.from.id, tenant);
    return;
  }
  if (['left', 'kicked', 'member', 'restricted'].includes(status)) {
    await env.DB.prepare('UPDATE tenants SET active=0,updated_at=? WHERE chat_id=?')
      .bind(now(), String(chat.id)).run();
  }
}
async function sendMyChannels(env, chatId, userId) {
  const tenants = await userTenants(env, userId);
  if (!tenants.length) return sendNoChannel(env, chatId);
  await setReviewMenu(env, userId);
  const lines = ['你接入的频道：'];
  for (const t of tenants) {
    const pending = await env.DB.prepare(
      "SELECT COUNT(*) c FROM submissions WHERE tenant_id=? AND status IN ('pending','failed')")
      .bind(t.id).first();
    lines.push('', `「${tenantLabel(t)}」${t.username ? ' @' + t.username : ''} · 待审 ${pending?.c || 0}`,
      `投稿链接：${submitLink(env, t)}`,
      `投稿说明：${tenantGuide(t) ? '已设置（/guide 查看）' : '未设置（/setguide 设置）'} · 页脚：${tenantFooter(env, t) ? '已设置（/footer 查看）' : '未设置（/setfooter 设置）'}`);
  }
  lines.push('', '/review 审核待审 · /history 记录 · /stats 统计',
    '/setguide 投稿格式提醒 · /setfooter 发布页脚模板');
  return tg(env, 'sendMessage', { chat_id: chatId, text: lines.join('\n'),
    link_preview_options: NO_PREVIEW,
    reply_markup: { inline_keyboard: tenants.map(t =>
      [{ text: `测试投稿到「${tenantLabel(t)}」`, callback_data: `target:${t.id}` }]) } });
}
async function connectChannel(env, chatId, userId, arg) {
  const raw = String(arg || '').trim()
    .replace(/^https?:\/\/t\.me\//i, '').replace(/\/$/, '');
  if (!raw) return send(env, chatId, '用法：/connect @你的频道用户名\n先把这个 bot 拉进频道、设为管理员并给发帖权限，再发这条。');
  const target = /^-?\d+$/.test(raw) ? raw : (raw.startsWith('@') ? raw : '@' + raw);
  const chat = await tg(env, 'getChat', { chat_id: target });
  if (!chat.ok) return send(env, chatId, '找不到这个频道，检查用户名。私有频道请把 bot 拉进频道设管理员后发 /mychannels。');
  if (chat.result.type !== 'channel') return send(env, chatId, '这不是频道。目前只支持频道投稿。');
  const me = await tg(env, 'getMe', {});
  const botMember = me.ok && await tg(env, 'getChatMember',
    { chat_id: chat.result.id, user_id: me.result.id });
  if (!botMember?.ok || botMember.result.status !== 'administrator')
    return send(env, chatId, 'bot 还不是这个频道的管理员。先把 @' + botUsername(env) + ' 拉进频道、设为管理员并给发帖权限，再发 /connect ' + target + '。');
  if (botMember.result.can_post_messages === false)
    return send(env, chatId, 'bot 在这个频道没有发帖权限，给它开 Post Messages 后再试。');
  const member = await tg(env, 'getChatMember', { chat_id: chat.result.id, user_id: userId });
  if (!member.ok || !['creator', 'administrator'].includes(member.result.status))
    return send(env, chatId, '你不是这个频道的管理员，不能接入。');
  const tenant = await upsertTenant(env, chat.result, userId);
  return sendTenantWelcome(env, userId, tenant);
}
async function targetTenant(env, userId) {
  const pref = await env.DB.prepare('SELECT tenant_id FROM user_prefs WHERE user_id=?')
    .bind(userId).first();
  if (pref?.tenant_id) {
    const t = await getTenant(env, pref.tenant_id);
    if (t) return t;
  }
  return legacyTenant(env);
}

async function handleMessage(env, msg, base) {
  const chatId = msg.chat.id, userId = msg.from.id;
  const media = extractMedia(msg);
  const text = (msg.text || msg.caption || '').trim();
  if (msg.chat.type !== 'private') return;
  // Commands first: strip @botname suffix and arguments, never treat as submission.
  const cmd = (text.split(/\s+/)[0] || '').split('@')[0].toLowerCase();
  if (cmd === '/start' || cmd === '/help') {
    const arg = (text.split(/\s+/)[1] || '').trim();
    // t<id> is the original tenant submit link; ch_<id> is the referral
    // source a tenant's published-post footer carries. Both land on that
    // tenant as the default target and are recorded as source ch_<id>.
    const tm = /^t(\d+)$/.exec(arg) || /^ch_(\d+)$/.exec(arg);
    if (tm) {
      const tenant = await getTenant(env, Number(tm[1]));
      if (!tenant || !tenant.active) {
        if (arg.startsWith('ch_')) await recordReferral(env, userId, arg, null);
        else return send(env, chatId, '这个频道还没接入投稿，或者 bot 已被移出频道。');
      } else {
        await recordReferral(env, userId, `ch_${tenant.id}`, tenant.id);
        await setUserTarget(env, userId, tenant.id);
        const welcome = isLegacy(env, tenant)
          ? '这里是主频道投稿。\n发：工具链接 + 卖给谁 + 现在收不收费，也可以发图片/视频/文件配说明，正文里带 #标签 会自动记下。\n选中了会在频道公开体检，只拆正经工具。' +
            guideBlock(env, tenant) + '\n/my 查我的投稿状态，/withdraw 编号 撤回。\n改稿：待审时直接编辑原投稿消息，或回复它发 /edit 新内容。留言：/msg 编号 内容。统计：/me。'
          : `这里是「${tenantLabel(tenant)}」的投稿入口。直接发你要投的内容，文字、图片、视频、文件都可以，配一句说明更好。\n投稿由该频道管理员审核，选中后发到频道，署名还是匿名你自己选。` +
            guideBlock(env, tenant) + '\n/my 查状态，/withdraw 编号 撤回。\n改稿：待审时直接编辑原投稿消息，或回复它发 /edit 新内容。留言：/msg 编号 内容。统计：/me。';
        return tg(env, 'sendMessage', { chat_id: chatId, text: welcome,
          link_preview_options: NO_PREVIEW, reply_markup: { inline_keyboard: entryRows(env) } });
      }
    } else if (arg) {
      const source = validSource(arg);
      if (source) await recordReferral(env, userId, source, null);
    }
    const tenant = await targetTenant(env, userId);
    const legacy = await legacyTenant(env);
    const mine = (await userTenants(env, userId)).filter(t => !isLegacy(env, t));
    const rows = [];
    if (legacy && tenant?.id !== legacy.id)
      rows.push([{ text: '投稿到主频道', callback_data: `target:${legacy.id}` }]);
    for (const t of mine)
      if (t.id !== tenant?.id)
        rows.push([{ text: `投稿到「${tenantLabel(t)}」`, callback_data: `target:${t.id}` }]);
    if (legacy && tenant?.id === legacy.id && !mine.length)
      rows.push([{ text: '投稿给主频道', callback_data: `target:${legacy.id}` }]);
    rows.push(...entryRows(env));
    const where = tenant && !isLegacy(env, tenant)
      ? `你现在的投稿目标是「${tenantLabel(tenant)}」，直接发内容就会投到那里。想换目标点下面。`
      : '直接发内容，默认投到主频道：工具链接 + 卖给谁 + 现在收不收费，也可以发图片/视频/文件配说明，正文里带 #标签 会自动记下。选中了会在频道公开体检，只拆正经工具。';
    return tg(env, 'sendMessage', { chat_id: chatId,
      text: where + guideBlock(env, tenant) + '\n/my 查我的投稿状态，/withdraw 编号 撤回。\n改稿：待审时直接编辑原投稿消息，或回复它发 /edit 新内容。留言：/msg 编号 内容。统计：/me。',
      link_preview_options: NO_PREVIEW, reply_markup: { inline_keyboard: rows } });
  }
  if (cmd === '/mychannels' || cmd === '/mychannel') return sendMyChannels(env, chatId, userId);
  if (cmd === '/connect') return connectChannel(env, chatId, userId, text.split(/\s+/)[1]);
  const templateCmd = /^\/(setguide|guide|clearguide|setfooter|footer|clearfooter)(?:@[A-Za-z0-9_]+)?(?:\s+|$)/.exec(text);
  if (templateCmd) {
    const name = templateCmd[1];
    const kind = name.includes('guide') ? 'guide' : 'footer';
    return handleTemplateCommand(env, chatId, userId, kind,
      text.slice(templateCmd[0].length), name.startsWith('clear'));
  }
  if (cmd === '/edit') return handleEditCommand(env, msg, text);
  if (cmd === '/msg') return handleMsgCommand(env, msg, text);
  if (cmd === '/me') return handleMeCommand(env, chatId, userId);
  if (cmd === '/my') {
    const { results } = await env.DB.prepare(
      `SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.user_id=? ORDER BY s.id DESC LIMIT 10`)
      .bind(userId).all();
    if (!results.length) return send(env, chatId, '你还没投过稿。发工具链接 + 卖给谁 + 现在收不收费即可投稿。');
    const label={pending:'待审',approved:'已批准',scheduled:'已排期',published:'已发布',rejected:'未选中',failed:'发布失败',cancelled:'已取消',withdrawn:'已撤回'};
    const fmt=t=>t?new Date(t*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'';
    const lines=results.map(r=>{
      let line=`#${r.id} ${label[r.status]||r.status} · ${r.tenant_title||(r.tenant_username?'@'+r.tenant_username:r.channel_id||'')} · ${fmt(r.created_at)}`;
      if(r.status==='scheduled'&&r.scheduled_at) line+=`（${fmt(r.scheduled_at)} 发布）`;
      if(r.tags) line+=`\n  ${r.tags}`;
      if(r.status==='rejected'&&r.reject_reason) line+=`\n  原因：${r.reject_reason}`;
      const preview=String(r.text||'').replace(/\s+/g,' ').slice(0,40);
      if(preview) line+=`\n  ${preview}`;
      return line;
    });
    return send(env, chatId, '我的投稿（最近 10 条）：\n\n'+lines.join('\n\n'));
  }
  if (cmd === '/admin' || cmd === '/review') return sendReviewList(env, chatId, userId);
  if (cmd === '/history' || cmd === '/records' || cmd === '/log')
    return sendHistory(env, chatId, userId, text.split(/\s+/)[1]);
  if (cmd === '/stats' || cmd === '/stat') return sendStats(env, chatId, userId);
  if (cmd === '/sources' || cmd === '/source') return sendSources(env, chatId, userId);
  if (cmd === '/scheduled') return sendScheduled(env, chatId, userId);
  if (cmd === '/banned') return sendBanned(env, chatId, userId);
  if (cmd === '/withdraw') { const id=Number(text.split(/\s+/)[1]); if(!id) return send(env,chatId,'用法：/withdraw 编号');
    const sub=await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(id).first();
    if(!sub||sub.user_id!==userId||!['pending','scheduled'].includes(sub.status)) return send(env,chatId,'这条不能撤回。');
    await env.DB.prepare("UPDATE submissions SET status='withdrawn',scheduled_at=NULL,reviewed_at=? WHERE id=?").bind(now(),id).run();
    return send(env,chatId,`编号 #${id} 已撤回。`); }
  if (cmd.startsWith('/')) return send(env, chatId,
    '可用命令：/start 投稿说明，/my 查投稿状态，/me 我的投稿统计，/edit 改待审投稿，/msg 给审核员留言，/withdraw 编号 撤回投稿，/mychannels 我的频道投稿链接，/connect @频道 接入频道，/review 审核待审，/history 记录，/stats 统计，/setguide 投稿格式提醒，/setfooter 发布页脚模板。');
  const tenant = await targetTenant(env, userId);
  if (!tenant || !tenant.active) {
    const legacy = await legacyTenant(env);
    return tg(env, 'sendMessage', { chat_id: chatId,
      text: '你上次投稿的频道已经断开接入，这条没有投出去。点下面改投主频道，或从目标频道的投稿链接重新进来。',
      reply_markup: legacy ? { inline_keyboard: [[{ text: '投稿到主频道', callback_data: `target:${legacy.id}` }]] } : undefined });
  }
  // A channel owner who connected their own channel but never picked a
  // target would silently land in the home queue. Ask first, keep nothing.
  const pref = await env.DB.prepare('SELECT tenant_id FROM user_prefs WHERE user_id=?')
    .bind(userId).first();
  if (!pref?.tenant_id) {
    const mine = (await userTenants(env, userId)).filter(t => !isLegacy(env, t));
    if (mine.length) {
      const legacy = await legacyTenant(env);
      const rows = mine.map(t =>
        [{ text: `投到「${tenantLabel(t)}」`, callback_data: `target:${t.id}` }]);
      if (legacy) rows.push([{ text: '投到主频道', callback_data: `target:${legacy.id}` }]);
      return tg(env, 'sendMessage', { chat_id: chatId,
        text: '这条还没投出去。你接了自己的频道，先选投到哪，选好再把内容发一次。',
        link_preview_options: NO_PREVIEW, reply_markup: { inline_keyboard: rows } });
    }
  }
  if (!media && (!text || text.length < 10)) return send(env, chatId,
    isLegacy(env, tenant) ? '太短了。发工具链接 + 卖给谁 + 现在收不收费。也可以发图片/视频/文件并配说明。'
      : `太短了。发你要投到「${tenantLabel(tenant)}」的内容，文字、图片、视频、文件都可以。`);
  if (text.length > 3500) return send(env, chatId, '太长了，控制在 3500 字内。');
  const banned = await env.DB.prepare('SELECT user_id FROM banned_users WHERE tenant_id=? AND user_id=?')
    .bind(tenant.id, userId).first();
  if (banned) return;
  if (media && msg.media_group_id) {
    const exist=await env.DB.prepare("SELECT * FROM submissions WHERE user_id=? AND tenant_id=? AND media_group_id=? AND status='pending'").bind(userId,tenant.id,msg.media_group_id).first();
    if(exist){const arr=mediaList(exist); if(arr.length<10){arr.push({...media,source_message_id:msg.message_id});
      await env.DB.prepare('UPDATE submissions SET media_json=?,text=CASE WHEN text=? THEN ? ELSE text END,tags=CASE WHEN tags IS NULL OR tags=? THEN ? ELSE tags END WHERE id=?').bind(JSON.stringify(arr),'',text,'',extractTags(text)||null,exist.id).run();}
      return;}
  }
  // rate limit: 3 per hour, 10 per day
  const hour = await env.DB.prepare('SELECT COUNT(*) c FROM submissions WHERE user_id=? AND created_at>?').bind(userId, now() - 3600).first();
  const day = await env.DB.prepare('SELECT COUNT(*) c FROM submissions WHERE user_id=? AND created_at>?').bind(userId, now() - 86400).first();
  if (hour.c >= 3 || day.c >= 10) return send(env, chatId, '投稿太频繁了，稍后再试。');
  const fp = await fingerprintFor(text, media ? [media] : []);
  const dup = await env.DB.prepare('SELECT id FROM submissions WHERE tenant_id=? AND fingerprint=? AND created_at>?').bind(tenant.id, fp, now() - 7 * 86400).first();
  if (dup) return send(env, chatId, '这条投过了，重复投稿已拦截。');
  const r = await env.DB.prepare(
    'INSERT INTO submissions(tenant_id,channel_id,user_id,username,text,tags,media_type,media_file_id,media_json,media_group_id,source_message_id,anonymous,fingerprint,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(tenant.id, tenant.chat_id, userId, msg.from.username || null, text, extractTags(text)||null, media?.type||null, media?.file_id||null, media?JSON.stringify([{...media,source_message_id:msg.message_id}]):null, msg.media_group_id||null, msg.message_id, 1, fp, 'pending', now()).run();
  const sid=r.meta.last_row_id;
  const kb=[];
  kb.push([{text:'署名发布',callback_data:`sign:${sid}`},{text:'✓ 匿名发布',callback_data:`anon:${sid}`}]);
  kb.push([{text:'撤回投稿',callback_data:`withdraw:${sid}`}]);
  await tg(env,'sendMessage',{chat_id:chatId,text:`收到，编号 #${sid}，投到「${tenantLabel(tenant)}」${media?'（含'+({photo:'图片',video:'视频',document:'文件',animation:'动图'}[media.type]||'媒体')+'）':''}，审核结果会通知你，发 /my 可查状态。待审时直接编辑你刚发的那条就能改稿。默认匿名发布，处理前可改选。`,
    reply_markup:{inline_keyboard:kb}});
  const fresh = await env.DB.prepare(`SELECT ${SUB_COLS} ${SUB_JOIN} WHERE s.id=?`).bind(sid).first();
  if (fresh) for (const oid of await tenantAdminIds(env, tenant)) await sendReviewCard(env, oid, fresh);
  if(env.REVIEW_GROUP_ID && isLegacy(env, tenant)) await send(env, env.REVIEW_GROUP_ID, `新投稿 #${sid}${media?'（含媒体）':''}，目标 ${tenantLabel(tenant)}，管理员私聊 bot 发 /review 审核。`);
}

const adminHtml = `<!doctype html><html lang=zh-CN><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>投稿审核</title>
<style>
:root{color-scheme:light dark;--bg:var(--tg-theme-bg-color,#fff);--text:var(--tg-theme-text-color,#111);
--hint:var(--tg-theme-hint-color,#707579);--btn:var(--tg-theme-button-color,#2481cc);--btn-text:var(--tg-theme-button-text-color,#fff);
--card:var(--tg-theme-secondary-bg-color,#f4f4f5);--accent:var(--tg-theme-accent-text-color,#2481cc);
--danger:#e53935;--border:color-mix(in srgb,var(--hint) 25%,transparent)}
*{box-sizing:border-box}body{margin:0;padding:20px 16px 32px;background:var(--bg);color:var(--text);
font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:16px;line-height:1.55}
h2{font-size:22px;margin:0 0 4px}.sub{color:var(--hint);font-size:14px;margin:0 0 14px}
.tabs{display:grid;grid-template-columns:repeat(5,1fr);gap:4px;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:4px;margin:0 0 16px}
.tabs button{background:transparent;color:var(--hint);border-radius:9px;padding:9px 6px}
.tabs button.active{background:var(--btn);color:var(--btn-text)}
.badge{display:inline-block;border-radius:999px;padding:2px 9px;font-size:12px;font-weight:600;white-space:nowrap}
.badge.published{background:color-mix(in srgb,#2e9e5b 18%,transparent);color:#2e9e5b}
.badge.rejected,.badge.failed{background:color-mix(in srgb,var(--danger) 14%,transparent);color:var(--danger)}
.badge.scheduled{background:color-mix(in srgb,var(--accent) 16%,transparent);color:var(--accent)}
.badge.cancelled,.badge.withdrawn{background:color-mix(in srgb,var(--hint) 20%,transparent);color:var(--hint)}
.times,.err{color:var(--hint);font-size:13px;margin-top:10px}.err{color:var(--danger)}
.card{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:16px;margin:0 0 14px}
.meta{display:flex;justify-content:space-between;gap:12px;color:var(--hint);font-size:13px;margin-bottom:10px;flex-wrap:wrap}
.meta b{color:var(--accent)}.body{white-space:pre-wrap;word-break:break-word}
input.field,select.field{width:100%;padding:10px 12px;border:1px solid var(--border);border-radius:12px;background:var(--bg);color:var(--text);font:inherit;font-size:14px;margin-top:8px}
textarea{width:100%;min-height:120px;resize:vertical;border:1px solid var(--border);border-radius:12px;padding:12px;
background:var(--bg);color:var(--text);font:inherit;font-size:15px;line-height:1.55}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px}
button{appearance:none;border:0;border-radius:12px;padding:12px 10px;font:inherit;font-size:15px;font-weight:600;cursor:pointer}
button:active{opacity:.75}button:disabled{opacity:.5}
.primary{grid-column:1/-1;background:var(--btn);color:var(--btn-text)}
.secondary{background:color-mix(in srgb,var(--hint) 16%,transparent);color:var(--text)}
.danger{background:transparent;color:var(--danger);border:1px solid color-mix(in srgb,var(--danger) 45%,transparent)}
.empty{text-align:center;color:var(--hint);padding:56px 16px;background:var(--card);border-radius:16px}
.stats{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px}
.stat{background:var(--card);border:1px solid var(--border);border-radius:16px;padding:16px}
.stat b{display:block;font-size:28px;line-height:1.2}.stat span{color:var(--hint);font-size:13px}
.bar-row{display:grid;grid-template-columns:52px 1fr 36px;gap:10px;align-items:center;font-size:13px;color:var(--hint);margin:8px 0}
.bar{height:10px;border-radius:99px;background:color-mix(in srgb,var(--hint) 18%,transparent);overflow:hidden}
.bar i{display:block;height:100%;background:var(--btn);border-radius:99px}
</style></head><body>
<h2>投稿审核</h2><p class=sub id=count>加载中…</p>
<select id=channel style="width:100%;padding:10px;border-radius:12px;margin:0 0 12px;background:var(--card);color:var(--text);border:1px solid var(--border);font:inherit;display:none"></select>
<nav class=tabs><button id=tab-pending class=active>待审</button><button id=tab-scheduled>排期</button><button id=tab-done>已处理</button><button id=tab-banned>黑名单</button><button id=tab-stats>统计</button></nav>
<div id=list></div>
<script>
const hashParams=new URLSearchParams(location.hash.slice(1));
const INIT_DATA=hashParams.get('tgWebAppData')||'';
const sdk=document.createElement('script');sdk.src='https://telegram.org/js/telegram-web-app.js';
sdk.onload=()=>{try{window.Telegram.WebApp.ready();window.Telegram.WebApp.expand()}catch(e){}};
document.head.append(sdk);
let tab='pending',channel='';
async function api(path,body){const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),12000);
 try{const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:INIT_DATA,...body}),signal:ctl.signal});return await r.json()}
 catch(e){return {ok:false,error:'network'}} finally{clearTimeout(timer)}}
const fmt=t=>t?new Date(t*1000).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'—';
const statusLabel={published:'已发布',rejected:'已拒绝',scheduled:'已排期',failed:'发布失败',cancelled:'已取消',withdrawn:'已撤回'};
function el(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e}
function card(s){
 const d=el('article','card'),meta=el('div','meta'),left=el('span');
 left.append(el('b',null,'#'+s.id),document.createTextNode('  '+(s.username?'@'+s.username:'ID '+s.user_id)+' · '+(s.anonymous?'匿名':'署名')+(s.channel_id?' · '+s.channel_id:'')));
 meta.append(left);
 if(tab==='done'||tab==='scheduled'){const b=el('span','badge '+s.status,statusLabel[s.status]||s.status);meta.append(b)}
 else meta.append(el('span',null,fmt(s.created_at)));
 d.append(meta);
 if(s.media_type){const box=el('div');box.style.margin='0 0 10px';box.append(el('div','times','媒体：'+s.media_type+' 加载中…'));d.append(box);
  fetch('/api/media',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:INIT_DATA,id:s.id})})
   .then(r=>r.ok?r.blob():Promise.reject()).then(b=>{const u=URL.createObjectURL(b);box.innerHTML='';
     const m=document.createElement(s.media_type==='video'||s.media_type==='animation'?'video':'img');
     m.src=u;m.style.maxWidth='100%';m.style.borderRadius='12px';if(m.tagName==='VIDEO'){m.controls=true;m.muted=true}
     if(s.media_type==='document'){const a=el('a',null,'打开文件');a.href=u;a.target='_blank';box.append(a)}else box.append(m)})
   .catch(()=>{box.innerHTML='';box.append(el('div','err','媒体预览加载失败'))})}
 let ta=null,tagInp=null,btnTextInp=null,btnUrlInp=null,reasonSel=null,reasonInp=null;
 if(tab==='pending'){ta=document.createElement('textarea');ta.value=s.edited_text||s.text;ta.maxLength=3500;d.append(ta);
  tagInp=document.createElement('input');tagInp.className='field';tagInp.placeholder='标签，如 #小程序 #收款（空格分隔）';tagInp.value=s.tags||'';d.append(tagInp);
  btnTextInp=document.createElement('input');btnTextInp.className='field';btnTextInp.placeholder='帖子按钮文字，如 打开工具';btnTextInp.value=s.button_text||'';btnTextInp.maxLength=64;d.append(btnTextInp);
  btnUrlInp=document.createElement('input');btnUrlInp.className='field';btnUrlInp.placeholder='帖子按钮链接 https://…（留空无按钮）';btnUrlInp.value=s.button_url||'';d.append(btnUrlInp);
  reasonSel=document.createElement('select');reasonSel.className='field';
  reasonSel.innerHTML='<option value="">拒绝理由（拒绝时选）</option>'+['不相关','广告推广','信息不全','已有同类','其他'].map(r=>'<option>'+r+'</option>').join('');
  d.append(reasonSel);
  reasonInp=document.createElement('input');reasonInp.className='field';reasonInp.placeholder='拒绝补充说明（可选，会发给投稿人）';reasonInp.maxLength=200;d.append(reasonInp)}
 else {d.append(el('div','body',(s.edited_text||s.text)+(s.media_count>1?'\\n（媒体组 '+s.media_count+' 个）':'')));
  if(s.tags)d.append(el('div','times',s.tags));
  if(s.button_url)d.append(el('div','times','按钮：'+(s.button_text||'打开链接')+' → '+s.button_url));
  if(s.status==='rejected'&&s.reject_reason)d.append(el('div','err','拒绝理由：'+s.reject_reason))}
 if(tab==='done'||tab==='scheduled'){
  const doneAt=s.status==='published'?s.published_at:(s.status==='scheduled'?s.scheduled_at:s.reviewed_at);
  const doneLabel=s.status==='published'?'发布于':(s.status==='scheduled'?'排期发布':'处理于');
  d.append(el('div','times','投稿于 '+fmt(s.created_at)+' · '+doneLabel+' '+fmt(doneAt)));
  if(s.publish_error)d.append(el('div','err','失败原因：'+s.publish_error+(s.retry_count?'（已重试 '+s.retry_count+' 次）':'')));
  if(s.status==='scheduled'&&tab==='scheduled'){
   const actions=el('div','actions');
   const mk2=(label,action,cls)=>{const btn=el('button',cls,label);btn.onclick=async()=>{btn.disabled=true;const j=await api('/api/review',{id:s.id,action});if(!j.ok&&j.error)alert(j.error);load()};return btn};
   actions.append(mk2('立即发布','publishNow','primary'),mk2('取消排期','cancel','danger'));d.append(actions);return d}
  if(s.status==='scheduled'||s.status==='failed'){
   const actions=el('div','actions');
   const btn=el('button',s.status==='failed'?'primary':'danger',s.status==='failed'?'重试发布':'取消排期');
   btn.onclick=async()=>{btn.disabled=true;btn.textContent='处理中…';
     const j=await api('/api/review',{id:s.id,action:s.status==='failed'?'retry':'cancel'});
     if(!j.ok&&j.error)alert(j.error);load()};
   actions.append(btn);d.append(actions)}
  return d}
 const actions=el('div','actions');
 const mk=(label,action,cls)=>{const btn=el('button',cls,label);
  btn.onclick=async()=>{actions.querySelectorAll('button').forEach(x=>x.disabled=true);btn.textContent='处理中…';
   const j=await api('/api/review',{id:s.id,action,text:ta.value,tags:tagInp.value,button_text:btnTextInp.value,button_url:btnUrlInp.value,
     reject_reason:[reasonSel.value,reasonInp.value.trim()].filter(Boolean).join('：')});
   if(!j.ok&&j.error)alert(j.error);load()};return btn};
 actions.append(mk('保存修改','save','secondary'),mk('拒绝','reject','danger'),mk('拉黑投稿人','ban','danger'),
   mk('立即发布','publish','primary'),mk('1 小时后','schedule1h','secondary'),mk('明天 9 点','scheduleTomorrow','secondary'));
 d.append(actions);return d}
function renderStats(j){
 const wrap=el('div'),grid=el('div','stats');
 const items=[['订阅数',j.subscribers??'—'],['投稿总数',j.total],['待审',j.pending],['已发布',j.published],
  ['已拒绝',j.rejected],['通过率',j.passRate==null?'—':Math.round(j.passRate*100)+'%'],
  ['排期中',j.scheduled],['发布失败',j.failed]];
 for(const [label,v] of items){const c=el('div','stat');c.append(el('b',null,String(v)),el('span',null,label));grid.append(c)}
 wrap.append(grid);
 const trend=el('div','card');trend.append(el('b',null,'订阅趋势（近 30 天）'));
 if(!j.trend.length)trend.append(el('div','times','暂无快照，Cron 每 5 分钟记一次'));
 const max=Math.max(1,...j.trend.map(x=>x.count));
 for(const x of j.trend){const row=el('div','bar-row');row.append(el('span',null,x.day.slice(5)));
  const bar=el('div','bar'),i=el('i');i.style.width=Math.max(3,x.count/max*100)+'%';bar.append(i);
  row.append(bar,el('span',null,String(x.count)));trend.append(row)}
 wrap.append(trend);
 if(j.tags&&j.tags.length){const tc=el('div','card');tc.append(el('b',null,'常用标签'));
  tc.append(el('div','times',j.tags.map(x=>x.tag+' ×'+x.count).join('　')));wrap.append(tc)}
 return wrap}
async function load(){const list=document.getElementById('list'),c=document.getElementById('count');
 for(const t of ['pending','scheduled','done','banned','stats'])document.getElementById('tab-'+t).classList.toggle('active',tab===t);
 c.textContent='加载中…';list.innerHTML='';
 const j=await api(tab==='stats'?'/api/stats':tab==='banned'?'/api/banned':'/api/list',{tab,channel:channel||undefined});list.innerHTML='';
 if(j.channels&&j.channels.length>1){const sel=document.getElementById('channel');sel.style.display='block';
  if(sel.options.length!==j.channels.length+1){sel.innerHTML='<option value="">全部频道</option>'+j.channels.map(c=>'<option>'+c+'</option>').join('');sel.value=channel}
  sel.onchange=()=>{channel=sel.value;load()}}
 if(!j.ok){c.textContent='';const box=el('div','empty',j.error==='network'?'网络连接失败，点下面重试':'无权限或登录失效，请从 bot 里重新打开');
  const rb=el('button','primary','重新加载');rb.style.marginTop='14px';rb.onclick=load;box.append(document.createElement('br'),rb);list.append(box);return}
 if(tab==='stats'){c.textContent='频道与投稿数据';list.append(renderStats(j));return}
 if(tab==='banned'){c.textContent='黑名单 '+j.items.length+' 人';
  const box=el('div','card'),inp=document.createElement('input');inp.placeholder='输入用户数字 ID 拉黑';inp.inputMode='numeric';
  inp.style.cssText='width:100%;padding:12px;border-radius:12px;border:1px solid var(--border);background:var(--bg);color:var(--text);font:inherit';
  const add=el('button','primary','加入黑名单');add.style.marginTop='10px';add.style.width='100%';
  add.onclick=async()=>{const j2=await api('/api/banned',{action:'add',user_id:Number(inp.value)});if(!j2.ok)alert(j2.error||'失败');load()};
  box.append(inp,add);list.append(box);
  for(const b of j.items){const d=el('div','card'),meta=el('div','meta');meta.append(el('span',null,'ID '+b.user_id),el('span',null,fmt(b.banned_at)));
   const rm=el('button','secondary','移出黑名单');rm.style.width='100%';
   rm.onclick=async()=>{await api('/api/banned',{action:'remove',user_id:b.user_id});load()};d.append(meta,rm);list.append(d)}
  return}
 c.textContent=j.items.length?(tab==='pending'?('共 '+j.items.length+' 条待处理'):tab==='scheduled'?('排期中 '+j.items.length+' 条'):('最近 '+j.items.length+' 条审核记录')):'';
 if(!j.items.length){list.innerHTML='<div class=empty>'+(tab==='pending'?'暂无待审投稿':tab==='scheduled'?'暂无排期':'暂无审核记录')+'</div>';return}
 for(const s of j.items)list.append(card(s))}
for(const t of ['pending','scheduled','done','banned','stats'])document.getElementById('tab-'+t).onclick=()=>{if(tab!==t){tab=t;load()}};
load();
</script></body></html>`;

async function api(env, req) {
  await ensureSchema(env);
  const body = await req.json().catch(() => ({}));
  const legacy = await legacyTenant(env);
  const legacyId = legacy?.id ?? 1;
  const user = await validateInitData(body.initData, env.BOT_TOKEN);
  if (!user || !owners(env).includes(user.id))
    return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
  const path = new URL(req.url).pathname;
  if (path === '/api/list') {
    const ch = body.channel && channels(env).includes(body.channel) ? body.channel : null;
    const cols="id,channel_id,user_id,username,text,edited_text,tags,button_text,button_url,reject_reason,media_type,anonymous,status,created_at,reviewed_at,scheduled_at,published_at,message_id,publish_error,retry_count,CASE WHEN media_json IS NULL THEN 0 ELSE json_array_length(media_json) END media_count";
    if (body.tab === 'done') {
      const { results } = await env.DB.prepare(
        `SELECT ${cols} FROM submissions WHERE tenant_id=${legacyId} AND status IN ('published','rejected','scheduled','failed','cancelled','withdrawn') ${ch?'AND channel_id=?':''}
         ORDER BY COALESCE(published_at,reviewed_at,scheduled_at,created_at) DESC, id DESC LIMIT 50`)
        .bind(...(ch?[ch]:[])).all();
      return Response.json({ ok: true, items: results, channels: channels(env) });
    }
    if (body.tab === 'scheduled') {
      const { results } = await env.DB.prepare(
        `SELECT ${cols} FROM submissions WHERE tenant_id=${legacyId} AND status='scheduled' ${ch?'AND channel_id=?':''} ORDER BY scheduled_at ASC LIMIT 50`)
        .bind(...(ch?[ch]:[])).all();
      return Response.json({ ok: true, items: results, channels: channels(env) });
    }
    const { results } = await env.DB.prepare(
      `SELECT ${cols} FROM submissions WHERE tenant_id=${legacyId} AND status='pending' ${ch?'AND channel_id=?':''} ORDER BY id ASC LIMIT 50`)
      .bind(...(ch?[ch]:[])).all();
    return Response.json({ ok: true, items: results, channels: channels(env) });
  }
  if (path === '/api/media') {
    const sub = await env.DB.prepare('SELECT media_type,media_file_id FROM submissions WHERE id=? AND tenant_id=?').bind(body.id, legacyId).first();
    if (!sub?.media_file_id) return Response.json({ ok:false, error:'no media' }, { status:404 });
    const f = await tg(env, 'getFile', { file_id: sub.media_file_id });
    if (!f.ok) return Response.json({ ok:false, error:f.description||'getFile failed' }, { status:502 });
    const r = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${f.result.file_path}`);
    if (!r.ok) return Response.json({ ok:false, error:'download failed' }, { status:502 });
    return new Response(r.body, { headers:{ 'content-type': r.headers.get('content-type')||'application/octet-stream', 'cache-control':'private, max-age=300' } });
  }
  if (path === '/api/banned') {
    if (body.action === 'add' || body.action === 'remove') {
      const uid = Number(body.user_id);
      if (!uid) return Response.json({ ok:false, error:'ID 无效' });
      if (owners(env).includes(uid)) return Response.json({ ok:false, error:'不能拉黑管理员' });
      if (body.action === 'add') await env.DB.prepare('INSERT OR IGNORE INTO banned_users(tenant_id,user_id,banned_at) VALUES(?,?,?)').bind(legacyId, uid, now()).run();
      else await env.DB.prepare('DELETE FROM banned_users WHERE tenant_id=? AND user_id=?').bind(legacyId, uid).run();
    }
    const { results } = await env.DB.prepare('SELECT user_id,banned_at FROM banned_users WHERE tenant_id=? ORDER BY banned_at DESC LIMIT 100').bind(legacyId).all();
    return Response.json({ ok:true, items: results });
  }
  if (path === '/api/stats') {
    const row = await env.DB.prepare(`SELECT COUNT(*) total,
      SUM(status='pending') pending, SUM(status='published') published, SUM(status='rejected') rejected,
      SUM(status='scheduled') scheduled, SUM(status='failed') failed FROM submissions WHERE tenant_id=${legacyId}`).first();
    const snap = await env.DB.prepare('SELECT count FROM subscriber_snapshots WHERE channel_id=? ORDER BY taken_at DESC LIMIT 1').bind(legacy?.chat_id || env.CHANNEL_ID).first();
    const { results: trend } = await env.DB.prepare(
      `SELECT date(taken_at,'unixepoch','+8 hours') day, MAX(count) count FROM subscriber_snapshots
       WHERE channel_id=? AND taken_at>? GROUP BY day ORDER BY day ASC`).bind(legacy?.chat_id || env.CHANNEL_ID, now()-30*86400).all();
    const { results: tagRows } = await env.DB.prepare(`SELECT tags FROM submissions WHERE tenant_id=${legacyId} AND tags IS NOT NULL AND tags<>'' ORDER BY id DESC LIMIT 500`).all();
    const tagCount={};
    for(const r of tagRows) for(const t of normalizeTags(r.tags).split(' ').filter(Boolean)) tagCount[t]=(tagCount[t]||0)+1;
    const tags=Object.entries(tagCount).map(([tag,count])=>({tag,count})).sort((a,b)=>b.count-a.count).slice(0,10);
    const decided=(row.published||0)+(row.rejected||0);
    return Response.json({ ok:true, total:row.total||0, pending:row.pending||0, published:row.published||0,
      rejected:row.rejected||0, scheduled:row.scheduled||0, failed:row.failed||0,
      passRate: decided? row.published/decided : null, subscribers: snap? snap.count : null, trend, tags });
  }
  if (path === '/api/review') {
    const sub = await env.DB.prepare('SELECT * FROM submissions WHERE id=? AND tenant_id=?').bind(body.id, legacyId).first();
    if (!sub) return Response.json({ ok: false, error: 'not found' });
    if (body.action === 'cancel') {
      if (sub.status !== 'scheduled') return Response.json({ ok:false, error:'不在排期中' });
      await env.DB.prepare("UPDATE submissions SET status='cancelled',scheduled_at=NULL,reviewed_at=? WHERE id=?").bind(now(),sub.id).run();
      await send(env, sub.user_id, '你的投稿排期已取消。');
      return Response.json({ ok:true });
    }
    if (body.action === 'ban') {
      if (owners(env).includes(sub.user_id)) return Response.json({ ok:false, error:'不能拉黑管理员' });
      await env.DB.prepare('INSERT OR IGNORE INTO banned_users(tenant_id,user_id,banned_at) VALUES(?,?,?)').bind(legacyId, sub.user_id, now()).run();
      if (sub.status === 'pending') await env.DB.prepare("UPDATE submissions SET status='rejected',reviewed_at=? WHERE id=?").bind(now(), sub.id).run();
      return Response.json({ ok:true });
    }
    if (body.action === 'publishNow') {
      if (sub.status !== 'scheduled') return Response.json({ ok:false, error:'不在排期中' });
      const r = await publish(env, sub);
      return Response.json({ ok:r.ok, error:r.error||null });
    }
    if (body.action === 'retry') {
      if (sub.status !== 'failed') return Response.json({ ok:false, error:'不在失败状态' });
      const r = await publish(env, sub);
      return Response.json({ ok:r.ok, error:r.error||null });
    }
    if (sub.status !== 'pending') return Response.json({ ok: false, error: 'not pending' });
    // edited text from review page (save / publish / schedule / reject all carry it)
    let edited = sub.edited_text;
    if (typeof body.text === 'string') {
      const t = body.text.trim();
      if ((!sub.media_file_id && t.length < 1) || t.length > 3500) return Response.json({ ok:false, error:'正文长度需在 1–3500 字' });
      edited = t === sub.text ? null : t;
      await env.DB.prepare('UPDATE submissions SET edited_text=? WHERE id=?').bind(edited, sub.id).run();
      sub.edited_text = edited;
    }
    if (typeof body.tags === 'string' || typeof body.button_text === 'string' || typeof body.button_url === 'string') {
      const tags = normalizeTags(body.tags ?? sub.tags) || null;
      const btnUrlRaw = String(body.button_url ?? sub.button_url ?? '').trim();
      const btnUrl = btnUrlRaw ? validButtonUrl(btnUrlRaw) : null;
      if (btnUrlRaw && !btnUrl) return Response.json({ ok:false, error:'按钮链接需是 http(s):// 开头的完整链接' });
      const btnText = String(body.button_text ?? sub.button_text ?? '').trim().slice(0,64) || null;
      await env.DB.prepare('UPDATE submissions SET tags=?,button_text=?,button_url=? WHERE id=?')
        .bind(tags, btnUrl?btnText:null, btnUrl, sub.id).run();
      sub.tags=tags; sub.button_text=btnUrl?btnText:null; sub.button_url=btnUrl;
    }
    if (body.action === 'save') return Response.json({ ok:true });
    if (body.action === 'reject') {
      let reason = String(body.reject_reason||'').trim().slice(0,200);
      // keep only known category + optional short note after ：
      const [cat,...rest]=reason.split('：');
      reason = REJECT_REASONS.includes(cat) ? [cat,rest.join('：').trim().slice(0,120)].filter(Boolean).join('：') : (reason?('其他：'+reason.slice(0,120)):'');
      await env.DB.prepare("UPDATE submissions SET status='rejected',reject_reason=?,reviewed_at=? WHERE id=?").bind(reason||null, now(), sub.id).run();
      await send(env, sub.user_id, '这次没选中，谢谢投稿。'+(reason?`\n原因：${reason}`:'')+'\n可以补齐信息或换个工具再投，发 /my 可查记录。');
    } else if (body.action === 'publish') {
      await env.DB.prepare("UPDATE submissions SET status='approved',reviewed_at=? WHERE id=?").bind(now(), sub.id).run();
      const r = await publish(env, sub);
      return Response.json({ ok:r.ok, error:r.error?('发布失败：'+r.error):null });
    } else if (body.action === 'schedule1h' || body.action === 'scheduleTomorrow') {
      let at = now() + 3600;
      if (body.action === 'scheduleTomorrow') {
        const d = new Date(Date.now() + 86400e3); d.setUTCHours(1, 0, 0, 0);
        at = Math.floor(d.getTime() / 1000);
      }
      await env.DB.prepare("UPDATE submissions SET status='scheduled',scheduled_at=?,reviewed_at=? WHERE id=?").bind(at, now(), sub.id).run();
      await send(env, sub.user_id, '投稿通过，已排期发布。');
    } else return Response.json({ ok:false, error:'unknown action' });
    return Response.json({ ok: true });
  }
  return Response.json({ ok: false }, { status: 404 });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return new Response('ok');
    if (url.pathname === '/setup') {
      await ensureSchema(env);
      const secret = url.searchParams.get('secret') || '';
      if (!env.WEBHOOK_SECRET || !timingSafeEqual(secret, env.WEBHOOK_SECRET))
        return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
      if (!env.BOT_TOKEN) return Response.json({ ok: false, error: 'BOT_TOKEN missing' }, { status: 500 });
      const base = url.origin;
      const webhook = await tg(env, 'setWebhook', { url: `${base}/webhook`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message','edited_message','callback_query','my_chat_member'] });
      // Default menu/commands are for submitters; the review Mini App and
      // admin commands are scoped to owner chats only.
      const menu = await tg(env, 'setChatMenuButton', { menu_button: { type: 'commands' } });
      for (const oid of owners(env)) await setReviewMenu(env, oid);
      const publicCommands = [
        { command: 'start', description: '投稿说明' },
        { command: 'help', description: '投稿说明' },
        { command: 'my', description: '查我的投稿状态' },
        { command: 'me', description: '我的投稿统计' },
        { command: 'edit', description: '改待审投稿（/edit 编号 新内容）' },
        { command: 'msg', description: '给审核员留言（/msg 编号 内容）' },
        { command: 'withdraw', description: '撤回投稿（/withdraw 编号）' },
        { command: 'mychannels', description: '我的频道和投稿链接（频道主）' },
        { command: 'connect', description: '接入我的频道（/connect @频道）' },
        { command: 'review', description: '审核我频道的待审投稿' },
        { command: 'history', description: '我频道的审核记录' },
        { command: 'stats', description: '我频道的投稿统计' },
        { command: 'guide', description: '查看/设置投稿格式提醒（频道主）' },
        { command: 'setguide', description: '设置投稿格式提醒（频道主）' },
        { command: 'footer', description: '查看/设置发布页脚（频道主）' },
        { command: 'setfooter', description: '设置发布页脚模板（频道主）' }
      ];
      const commands = await tg(env, 'setMyCommands', { commands: publicCommands });
      for (const oid of owners(env))
        await tg(env, 'setMyCommands', { scope: { type: 'chat', chat_id: oid }, commands: [...publicCommands,
          { command: 'admin', description: '审核待审投稿（管理员）' },
          { command: 'scheduled', description: '排期列表（管理员）' },
          { command: 'banned', description: '黑名单（管理员）' },
          { command: 'sources', description: '来源统计（管理员）' },
        ] });
      await tg(env, 'setMyDescription', { description: '频道投稿审核 bot。读者从你的专属链接投稿，你在私聊点按钮审核发布，不用部署、不用服务器。把 bot 拉进你的频道设为管理员，再发 /mychannels 拿投稿链接。也可以给主频道 @yourchannel 投稿：工具链接 + 卖给谁 + 现在收不收费。' });
      await tg(env, 'setMyShortDescription', { short_description: '拉进频道就能收投稿，私聊点按钮审核。' });
      const info = await tg(env, 'getWebhookInfo', {});
      const chat = await tg(env, 'getChat', { chat_id: env.CHANNEL_ID || '@yourchannel' });
      return Response.json({ ok: !!(webhook.ok && menu.ok && commands.ok),
        webhook: !!webhook.ok, menu: !!menu.ok, commands: !!commands.ok,
        webhook_url: info.result?.url || null, pending: info.result?.pending_update_count ?? null,
        last_error: info.result?.last_error_message || null,
        pinned_message_id: chat.result?.pinned_message?.message_id ?? null });
    }
    if (url.pathname === '/push-review') {
      const secret = url.searchParams.get('secret') || '';
      if (!env.WEBHOOK_SECRET || !timingSafeEqual(secret, env.WEBHOOK_SECRET))
        return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
      const { results } = await env.DB.prepare(
        "SELECT id,status FROM submissions WHERE status IN ('pending','failed') ORDER BY id ASC LIMIT 10").all();
      for (const oid of owners(env)) await sendReviewList(env, oid, oid);
      return Response.json({ ok: true, pending: results.map(r => r.id) });
    }
    if (url.pathname === '/admin') return new Response(adminHtml, { headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } });
    if (url.pathname.startsWith('/api/') && req.method === 'POST') return api(env, req);
    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (env.WEBHOOK_SECRET && req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET)
        return new Response('forbidden', { status: 403 });
      const update = await req.json().catch(() => null);
      await ensureSchema(env);
      if (update?.my_chat_member) await handleMyChatMember(env, update.my_chat_member);
      if (update?.message) await handleMessage(env, update.message, url.origin);
      if (update?.edited_message) await handleEditedMessage(env, update.edited_message);
      if (update?.callback_query) await handleCallback(env, update.callback_query);
      return new Response('ok');
    }
    return new Response('submission bot');
  },
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    const { results } = await env.DB.prepare(
      "SELECT * FROM submissions WHERE status='scheduled' AND scheduled_at<=? ORDER BY scheduled_at ASC LIMIT 10").bind(now()).all();
    for (const sub of results) await publish(env, sub);
    // subscriber snapshot per tenant (Bot API cannot give views; member count only)
    const { results: tenants } = await env.DB.prepare(
      'SELECT chat_id FROM tenants WHERE active=1 ORDER BY id ASC LIMIT 50').all();
    for (const t of tenants) {
      const j = await tg(env, 'getChatMemberCount', { chat_id: t.chat_id });
      if (j.ok) await env.DB.prepare('INSERT INTO subscriber_snapshots(channel_id,count,taken_at) VALUES(?,?,?)')
        .bind(t.chat_id, j.result, now()).run();
    }
  }
};
