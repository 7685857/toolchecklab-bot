// 投稿 bot MVP — Cloudflare Workers + D1, no build step.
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

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.log('tg error', method, j.error_code, j.description);
  return j;
}
const send = (env, chat_id, text) => tg(env, 'sendMessage', { chat_id, text, disable_web_page_preview: false });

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
function postButtons(env,sub){
  const rows=[];
  const url=validButtonUrl(sub.button_url), text=String(sub.button_text||'').trim().slice(0,64);
  if(url) rows.push([{text:text||'打开链接',url}]);
  const dUrl=validButtonUrl(env.BUTTON_URL), dText=String(env.BUTTON_TEXT||'').trim().slice(0,64);
  if(dUrl && dUrl!==url) rows.push([{text:dText||'投稿',url:dUrl}]);
  return rows.length?{inline_keyboard:rows}:undefined;
}
function publishText(env,sub){
  let t=(sub.edited_text||sub.text||'').trim();
  const tags=normalizeTags(sub.tags);
  const missing=tags?tags.split(' ').filter(tag=>!t.includes(tag)):[];
  if(missing.length) t+=(t?'\n\n':'')+missing.join(' ');
  if(!sub.anonymous && sub.username) t+=`\n\n投稿：@${sub.username}`;
  const footer=String(env.FOOTER_TEXT||'').trim();
  if(footer) t+=(t?'\n\n':'')+footer;
  return t;
}
const mediaList=sub=>{try{const a=JSON.parse(sub.media_json||'[]');if(Array.isArray(a)&&a.length)return a}catch{} return sub.media_file_id?[{type:sub.media_type,file_id:sub.media_file_id}]:[]};
async function publish(env, sub) {
  const chat_id = sub.channel_id || channels(env)[0];
  const caption = publishText(env,sub);
  const reply_markup = postButtons(env,sub);
  let j;
  const medias=mediaList(sub);
  if (medias.length>1) {
    const group=medias.slice(0,10).map((m,i)=>({type:m.type==='animation'?'document':m.type,media:m.file_id,...(i===0&&caption.length<=1024?{caption}:{})}));
    j=await tg(env,'sendMediaGroup',{chat_id,media:group});
    if(j.ok&&caption.length>1024) await tg(env,'sendMessage',{chat_id,text:caption,reply_markup});
    else if(j.ok&&reply_markup){
      // sendMediaGroup has no reply_markup; attach buttons by editing first caption, fall back to a button message.
      const first=j.result[0];
      const e=await tg(env,'editMessageCaption',{chat_id,message_id:first.message_id,caption:caption||undefined,reply_markup});
      if(!e.ok) await tg(env,'sendMessage',{chat_id,text:'链接：',reply_markup});
    }
    if(j.ok) j={ok:true,result:j.result[0]};
  } else if (sub.media_type && sub.media_file_id) {
    const method = { photo:'sendPhoto', video:'sendVideo', document:'sendDocument', animation:'sendAnimation' }[sub.media_type] || 'sendDocument';
    const key = { photo:'photo', video:'video', document:'document', animation:'animation' }[sub.media_type] || 'document';
    if (caption.length <= 1024) {
      j = await tg(env, method, { chat_id, [key]: sub.media_file_id, caption: caption || undefined, reply_markup });
    } else {
      j = await tg(env, method, { chat_id, [key]: sub.media_file_id });
      if (j.ok) await tg(env, 'sendMessage', { chat_id, text: caption, reply_markup });
    }
  } else {
    j = await tg(env, 'sendMessage', { chat_id, text: caption, reply_markup });
  }
  if (j.ok) {
    await env.DB.prepare("UPDATE submissions SET status='published', published_at=?, message_id=?, publish_error=NULL WHERE id=?")
      .bind(now(), j.result.message_id, sub.id).run();
    await send(env, sub.user_id, `你的投稿已发布到 ${chat_id}。`);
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
  for (const oid of owners(env)) await send(env, oid, `投稿 #${sub.id} 发布失败：${err}\n打开审核页「已处理」可重试。`);
  return { ok:false, error:err };
}

const PIN_HTML = `<b>频道</b>
只做一件事：判断独立开发者的工具能不能收费。

不搬资讯。每条说清谁会付钱、竞品卖多少钱、我们试了没有、结果怎么样。数据难看也发。

固定栏目 <b>工具收费实测</b>，每周一期。已发两期：投稿 bot、个人小程序图片工具。

想让自己的工具被体检，找 @your_bot 投稿：
工具链接 + 卖给谁 + 现在收不收费

选中公开拆，不收费。署名还是匿名，投稿时你自己选。`;

async function sendPin(env) {
  const channel = env.CHANNEL_ID || '@yourchannel';
  const j = await tg(env, 'sendMessage', { chat_id: channel, text: PIN_HTML, parse_mode: 'HTML' });
  if (!j.ok) return { ok: false, error: j.description || ('Telegram error ' + (j.error_code || 'unknown')) };
  const messageId = j.result.message_id;
  const p = await tg(env, 'pinChatMessage', { chat_id: channel, message_id: messageId, disable_notification: true });
  if (!p.ok) return { ok: false, message_id: messageId, error: '已发送但置顶失败：' + (p.description || p.error_code || 'unknown') };
  return { ok: true, message_id: messageId };
}

const GROUP_PIN_HTML = `<b>讨论组</b>
这里聊工具能不能收费。

想让自己的工具被体检，找 @your_bot 投稿：
工具链接 + 卖给谁 + 现在收不收费

选中了会在频道公开体检。
只拆正经工具，灰产、刷量、代充不接。`;

async function sendGroupPin(env) {
  const channel = env.CHANNEL_ID || '@yourchannel';
  const chat = await tg(env, 'getChat', { chat_id: channel });
  if (!chat.ok) return { ok: false, error: '查频道失败：' + (chat.description || chat.error_code || 'unknown') };
  const groupId = chat.result?.linked_chat_id;
  if (!groupId) return { ok: false, error: '频道没有绑定讨论组（linked_chat_id 为空）' };
  const j = await tg(env, 'sendMessage', { chat_id: groupId, text: GROUP_PIN_HTML, parse_mode: 'HTML' });
  if (!j.ok) return { ok: false, group_id: groupId, error: j.description || ('Telegram error ' + (j.error_code || 'unknown')) };
  const messageId = j.result.message_id;
  const p = await tg(env, 'pinChatMessage', { chat_id: groupId, message_id: messageId, disable_notification: true });
  if (!p.ok) return { ok: false, group_id: groupId, message_id: messageId, error: '已发送但置顶失败：' + (p.description || p.error_code || 'unknown') };
  return { ok: true, group_id: groupId, message_id: messageId };
}

async function handleCallback(env, cq) {
  const wm=/^withdraw:(\d+)$/.exec(cq.data||'');
  if(wm){const id=Number(wm[1]);const sub=await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(id).first();
    if(!sub||sub.user_id!==cq.from.id||!['pending','scheduled'].includes(sub.status))
      return tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'这条不能撤回了',show_alert:true});
    await env.DB.prepare("UPDATE submissions SET status='withdrawn',scheduled_at=NULL,reviewed_at=? WHERE id=?").bind(now(),id).run();
    await tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'已撤回'});
    if(cq.message) await tg(env,'editMessageText',{chat_id:cq.message.chat.id,message_id:cq.message.message_id,text:`编号 #${id} 已撤回。`});
    return;}

  const cm=/^chan:(\d+):(\d+)$/.exec(cq.data||'');
  if (cm) {
    const id=Number(cm[1]), ch=channels(env)[Number(cm[2])];
    const sub=await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(id).first();
    if(!sub || sub.user_id!==cq.from.id || !ch || ['published','rejected','cancelled'].includes(sub.status))
      return tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'这条已处理，不能改了',show_alert:true});
    await env.DB.prepare('UPDATE submissions SET channel_id=? WHERE id=?').bind(ch,id).run();
    return tg(env,'answerCallbackQuery',{callback_query_id:cq.id,text:'目标频道：'+ch});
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

async function handleMessage(env, msg, base) {
  const chatId = msg.chat.id, userId = msg.from.id;
  const media = msg.photo ? { type:'photo', file_id: msg.photo[msg.photo.length-1].file_id }
    : msg.video ? { type:'video', file_id: msg.video.file_id }
    : msg.animation ? { type:'animation', file_id: msg.animation.file_id }
    : msg.document ? { type:'document', file_id: msg.document.file_id } : null;
  const text = (msg.text || msg.caption || '').trim();
  if (msg.chat.type !== 'private') return;
  // Commands first: strip @botname suffix and arguments, never treat as submission.
  const cmd = (text.split(/\s+/)[0] || '').split('@')[0].toLowerCase();
  if (cmd === '/start' || cmd === '/help') return send(env, chatId,
    '这里是投稿。\n发：工具链接 + 卖给谁 + 现在收不收费，也可以发图片/视频/文件配说明，正文里带 #标签 会自动记下。\n选中了会在频道公开体检，只拆正经工具。\n/my 查我的投稿状态，/withdraw 编号 撤回。');
  if (cmd === '/my') {
    const { results } = await env.DB.prepare(
      'SELECT id,channel_id,status,tags,reject_reason,created_at,scheduled_at,published_at,text FROM submissions WHERE user_id=? ORDER BY id DESC LIMIT 10')
      .bind(userId).all();
    if (!results.length) return send(env, chatId, '你还没投过稿。发工具链接 + 卖给谁 + 现在收不收费即可投稿。');
    const label={pending:'待审',approved:'已批准',scheduled:'已排期',published:'已发布',rejected:'未选中',failed:'发布失败',cancelled:'已取消',withdrawn:'已撤回'};
    const fmt=t=>t?new Date(t*1000).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'';
    const lines=results.map(r=>{
      let line=`#${r.id} ${label[r.status]||r.status} · ${r.channel_id||''} · ${fmt(r.created_at)}`;
      if(r.status==='scheduled'&&r.scheduled_at) line+=`（${fmt(r.scheduled_at)} 发布）`;
      if(r.tags) line+=`\n  ${r.tags}`;
      if(r.status==='rejected'&&r.reject_reason) line+=`\n  原因：${r.reject_reason}`;
      const preview=String(r.text||'').replace(/\s+/g,' ').slice(0,40);
      if(preview) line+=`\n  ${preview}`;
      return line;
    });
    return send(env, chatId, '我的投稿（最近 10 条）：\n\n'+lines.join('\n\n'));
  }
  if (cmd === '/admin') {
    if (!owners(env).includes(userId)) return send(env, chatId, '审核页仅管理员可用。');
    const adminUrl = `${base || env.PUBLIC_BASE_URL || ''}/admin`;
    return tg(env, 'sendMessage', { chat_id: chatId, text: '打开审核页处理待审投稿。',
      reply_markup: { inline_keyboard: [[{ text: '打开审核页', web_app: { url: adminUrl } }]] } });
  }
  if (cmd === '/pin') {
    if (!owners(env).includes(userId)) return send(env, chatId, '仅管理员可用。');
    const r = await sendPin(env);
    return send(env, chatId, r.ok ? `置顶已发送并置顶，message_id=${r.message_id}` : `置顶失败：${r.error}${r.message_id ? `（message_id=${r.message_id}）` : ''}`);
  }
  if (cmd === '/pingroup') {
    if (!owners(env).includes(userId)) return send(env, chatId, '仅管理员可用。');
    const r = await sendGroupPin(env);
    return send(env, chatId, r.ok ? `讨论组置顶已发送并置顶，group_id=${r.group_id}，message_id=${r.message_id}` : `讨论组置顶失败：${r.error}${r.message_id ? `（message_id=${r.message_id}）` : ''}`);
  }
  if (cmd === '/withdraw') { const id=Number(text.split(/\s+/)[1]); if(!id) return send(env,chatId,'用法：/withdraw 编号');
    const sub=await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(id).first();
    if(!sub||sub.user_id!==userId||!['pending','scheduled'].includes(sub.status)) return send(env,chatId,'这条不能撤回。');
    await env.DB.prepare("UPDATE submissions SET status='withdrawn',scheduled_at=NULL,reviewed_at=? WHERE id=?").bind(now(),id).run();
    return send(env,chatId,`编号 #${id} 已撤回。`); }
  if (cmd.startsWith('/')) return send(env, chatId, '可用命令：/start 投稿说明，/my 查投稿状态，/withdraw 编号 撤回投稿，/admin 审核（管理员）。');
  if (!media && (!text || text.length < 10)) return send(env, chatId, '太短了。发工具链接 + 卖给谁 + 现在收不收费。也可以发图片/视频/文件并配说明。');
  if (text.length > 3500) return send(env, chatId, '太长了，控制在 3500 字内。');
  const banned = await env.DB.prepare('SELECT user_id FROM banned_users WHERE user_id=?').bind(userId).first();
  if (banned) return;
  if (media && msg.media_group_id) {
    const exist=await env.DB.prepare("SELECT * FROM submissions WHERE user_id=? AND media_group_id=? AND status='pending'").bind(userId,msg.media_group_id).first();
    if(exist){const arr=mediaList(exist); if(arr.length<10){arr.push(media);
      await env.DB.prepare('UPDATE submissions SET media_json=?,text=CASE WHEN text=? THEN ? ELSE text END,tags=CASE WHEN tags IS NULL OR tags=? THEN ? ELSE tags END WHERE id=?').bind(JSON.stringify(arr),'',text,'',extractTags(text)||null,exist.id).run();}
      return;}
  }
  // rate limit: 3 per hour, 10 per day
  const hour = await env.DB.prepare('SELECT COUNT(*) c FROM submissions WHERE user_id=? AND created_at>?').bind(userId, now() - 3600).first();
  const day = await env.DB.prepare('SELECT COUNT(*) c FROM submissions WHERE user_id=? AND created_at>?').bind(userId, now() - 86400).first();
  if (hour.c >= 3 || day.c >= 10) return send(env, chatId, '投稿太频繁了，稍后再试。');
  const fp = await sha256Hex((media?media.file_id+'|':'') + text.toLowerCase().replace(/\s+/g, ' '));
  const dup = await env.DB.prepare('SELECT id FROM submissions WHERE fingerprint=? AND created_at>?').bind(fp, now() - 7 * 86400).first();
  if (dup) return send(env, chatId, '这条投过了，重复投稿已拦截。');
  const r = await env.DB.prepare(
    'INSERT INTO submissions(channel_id,user_id,username,text,tags,media_type,media_file_id,media_json,media_group_id,fingerprint,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(channels(env)[0], userId, msg.from.username || null, text, extractTags(text)||null, media?.type||null, media?.file_id||null, media?JSON.stringify([media]):null, msg.media_group_id||null, fp, 'pending', now()).run();
  const sid=r.meta.last_row_id, chs=channels(env);
  const kb=[];
  if (chs.length>1) kb.push(chs.map((c,i)=>({text:c,callback_data:`chan:${sid}:${i}`})));
  kb.push([{text:'署名发布',callback_data:`sign:${sid}`},{text:'匿名发布',callback_data:`anon:${sid}`}]);
  kb.push([{text:'撤回投稿',callback_data:`withdraw:${sid}`}]);
  await tg(env,'sendMessage',{chat_id:chatId,text:`收到，编号 #${sid}${media?'（含'+({photo:'图片',video:'视频',document:'文件',animation:'动图'}[media.type]||'媒体')+'）':''}，审核结果会通知你，发 /my 可查状态。${chs.length>1?'先选目标频道，再选署名还是匿名。':'发布时署名还是匿名？'}`,
    reply_markup:{inline_keyboard:kb}});
  for (const oid of owners(env)) await send(env, oid, `新投稿 #${r.meta.last_row_id}，打开审核页处理。`);
  if(env.REVIEW_GROUP_ID) await send(env, env.REVIEW_GROUP_ID, `新投稿 #${sid}${media?'（含媒体）':''}，目标 ${channels(env)[0]}，请打开审核页处理。`);
}

const adminHtml = `<!doctype html><html lang=zh-CN><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>投稿审核</title><script src="https://telegram.org/js/telegram-web-app.js"></script>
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
const tg=window.Telegram.WebApp;tg.ready();tg.expand();
let tab='pending',channel='';
async function api(path,body){const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:tg.initData,...body})});return r.json()}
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
  fetch('/api/media',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({initData:tg.initData,id:s.id})})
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
 else {d.append(el('div','body',(s.edited_text||s.text)+(s.media_count>1?'\n（媒体组 '+s.media_count+' 个）':'')));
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
 if(!j.ok){c.textContent='';list.innerHTML='<div class=empty>无权限或登录失效<br>请从 bot 里重新打开</div>';return}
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
  const body = await req.json().catch(() => ({}));
  const user = await validateInitData(body.initData, env.BOT_TOKEN);
  if (!user || !owners(env).includes(user.id))
    return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
  const path = new URL(req.url).pathname;
  if (path === '/api/list') {
    const ch = body.channel && channels(env).includes(body.channel) ? body.channel : null;
    const cols="id,channel_id,user_id,username,text,edited_text,tags,button_text,button_url,reject_reason,media_type,anonymous,status,created_at,reviewed_at,scheduled_at,published_at,message_id,publish_error,retry_count,CASE WHEN media_json IS NULL THEN 0 ELSE json_array_length(media_json) END media_count";
    if (body.tab === 'done') {
      const { results } = await env.DB.prepare(
        `SELECT ${cols} FROM submissions WHERE status IN ('published','rejected','scheduled','failed','cancelled','withdrawn') ${ch?'AND channel_id=?':''}
         ORDER BY COALESCE(published_at,reviewed_at,scheduled_at,created_at) DESC, id DESC LIMIT 50`)
        .bind(...(ch?[ch]:[])).all();
      return Response.json({ ok: true, items: results, channels: channels(env) });
    }
    if (body.tab === 'scheduled') {
      const { results } = await env.DB.prepare(
        `SELECT ${cols} FROM submissions WHERE status='scheduled' ${ch?'AND channel_id=?':''} ORDER BY scheduled_at ASC LIMIT 50`)
        .bind(...(ch?[ch]:[])).all();
      return Response.json({ ok: true, items: results, channels: channels(env) });
    }
    const { results } = await env.DB.prepare(
      `SELECT ${cols} FROM submissions WHERE status='pending' ${ch?'AND channel_id=?':''} ORDER BY id ASC LIMIT 50`)
      .bind(...(ch?[ch]:[])).all();
    return Response.json({ ok: true, items: results, channels: channels(env) });
  }
  if (path === '/api/media') {
    const sub = await env.DB.prepare('SELECT media_type,media_file_id FROM submissions WHERE id=?').bind(body.id).first();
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
      if (body.action === 'add') await env.DB.prepare('INSERT OR IGNORE INTO banned_users(user_id,banned_at) VALUES(?,?)').bind(uid, now()).run();
      else await env.DB.prepare('DELETE FROM banned_users WHERE user_id=?').bind(uid).run();
    }
    const { results } = await env.DB.prepare('SELECT user_id,banned_at FROM banned_users ORDER BY banned_at DESC LIMIT 100').all();
    return Response.json({ ok:true, items: results });
  }
  if (path === '/api/stats') {
    const row = await env.DB.prepare(`SELECT COUNT(*) total,
      SUM(status='pending') pending, SUM(status='published') published, SUM(status='rejected') rejected,
      SUM(status='scheduled') scheduled, SUM(status='failed') failed FROM submissions`).first();
    const snap = await env.DB.prepare('SELECT count FROM subscriber_snapshots ORDER BY taken_at DESC LIMIT 1').first();
    const { results: trend } = await env.DB.prepare(
      `SELECT date(taken_at,'unixepoch','+8 hours') day, MAX(count) count FROM subscriber_snapshots
       WHERE taken_at>? GROUP BY day ORDER BY day ASC`).bind(now()-30*86400).all();
    const { results: tagRows } = await env.DB.prepare("SELECT tags FROM submissions WHERE tags IS NOT NULL AND tags<>'' ORDER BY id DESC LIMIT 500").all();
    const tagCount={};
    for(const r of tagRows) for(const t of normalizeTags(r.tags).split(' ').filter(Boolean)) tagCount[t]=(tagCount[t]||0)+1;
    const tags=Object.entries(tagCount).map(([tag,count])=>({tag,count})).sort((a,b)=>b.count-a.count).slice(0,10);
    const decided=(row.published||0)+(row.rejected||0);
    return Response.json({ ok:true, total:row.total||0, pending:row.pending||0, published:row.published||0,
      rejected:row.rejected||0, scheduled:row.scheduled||0, failed:row.failed||0,
      passRate: decided? row.published/decided : null, subscribers: snap? snap.count : null, trend, tags });
  }
  if (path === '/api/review') {
    const sub = await env.DB.prepare('SELECT * FROM submissions WHERE id=?').bind(body.id).first();
    if (!sub) return Response.json({ ok: false, error: 'not found' });
    if (body.action === 'cancel') {
      if (sub.status !== 'scheduled') return Response.json({ ok:false, error:'不在排期中' });
      await env.DB.prepare("UPDATE submissions SET status='cancelled',scheduled_at=NULL,reviewed_at=? WHERE id=?").bind(now(),sub.id).run();
      await send(env, sub.user_id, '你的投稿排期已取消。');
      return Response.json({ ok:true });
    }
    if (body.action === 'ban') {
      if (owners(env).includes(sub.user_id)) return Response.json({ ok:false, error:'不能拉黑管理员' });
      await env.DB.prepare('INSERT OR IGNORE INTO banned_users(user_id,banned_at) VALUES(?,?)').bind(sub.user_id, now()).run();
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
      const secret = url.searchParams.get('secret') || '';
      if (!env.WEBHOOK_SECRET || !timingSafeEqual(secret, env.WEBHOOK_SECRET))
        return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
      if (!env.BOT_TOKEN) return Response.json({ ok: false, error: 'BOT_TOKEN missing' }, { status: 500 });
      const base = url.origin;
      const webhook = await tg(env, 'setWebhook', { url: `${base}/webhook`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message','callback_query'] });
      const menu = await tg(env, 'setChatMenuButton', { menu_button: { type: 'web_app', text: '审核', web_app: { url: `${base}/admin` } } });
      const commands = await tg(env, 'setMyCommands', { commands: [
        { command: 'start', description: '投稿说明' },
        { command: 'help', description: '投稿说明' },
        { command: 'my', description: '查我的投稿状态' },
        { command: 'withdraw', description: '撤回投稿（/withdraw 编号）' },
        { command: 'admin', description: '审核（管理员）' },
        { command: 'pin', description: '发频道置顶（管理员）' },
        { command: 'pingroup', description: '发讨论组置顶（管理员）' }
      ] });
      const info = await tg(env, 'getWebhookInfo', {});
      const chat = await tg(env, 'getChat', { chat_id: env.CHANNEL_ID || '@yourchannel' });
      return Response.json({ ok: !!(webhook.ok && menu.ok && commands.ok),
        webhook: !!webhook.ok, menu: !!menu.ok, commands: !!commands.ok,
        webhook_url: info.result?.url || null, pending: info.result?.pending_update_count ?? null,
        last_error: info.result?.last_error_message || null,
        pinned_message_id: chat.result?.pinned_message?.message_id ?? null });
    }
    if (url.pathname === '/pin-group') {
      const secret = url.searchParams.get('secret') || '';
      if (!env.WEBHOOK_SECRET || !timingSafeEqual(secret, env.WEBHOOK_SECRET))
        return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
      const r = await sendGroupPin(env);
      return Response.json(r, { status: r.ok ? 200 : 502 });
    }
    if (url.pathname === '/admin') return new Response(adminHtml, { headers: { 'content-type': 'text/html;charset=utf-8' } });
    if (url.pathname.startsWith('/api/') && req.method === 'POST') return api(env, req);
    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (env.WEBHOOK_SECRET && req.headers.get('x-telegram-bot-api-secret-token') !== env.WEBHOOK_SECRET)
        return new Response('forbidden', { status: 403 });
      const update = await req.json().catch(() => null);
      if (update?.message) await handleMessage(env, update.message, url.origin);
      if (update?.callback_query) await handleCallback(env, update.callback_query);
      return new Response('ok');
    }
    return new Response('submission bot');
  },
  async scheduled(event, env, ctx) {
    const { results } = await env.DB.prepare(
      "SELECT * FROM submissions WHERE status='scheduled' AND scheduled_at<=? ORDER BY scheduled_at ASC LIMIT 10").bind(now()).all();
    for (const sub of results) await publish(env, sub);
    // subscriber snapshot (Bot API cannot give views; member count only)
    for (const ch of channels(env)) {
      const j = await tg(env, 'getChatMemberCount', { chat_id: ch });
      if (j.ok) await env.DB.prepare('INSERT INTO subscriber_snapshots(channel_id,count,taken_at) VALUES(?,?,?)')
        .bind(ch, j.result, now()).run();
    }
  }
};
