'use strict';

function createPwaHtml(ctx) {
  const { SIDECAR_PREFIX, KIT_VER, parseCookies } = ctx;
  const THEME_BG_MAP = { morning: '#F6F1E7', sunset: '#EDE3D3', hearth: '#16130F', bamboo: '#E3EBDD' };
  function safeJsonForScript(val) {
    return JSON.stringify(val)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029');
  }

  function safeDecodeURIComponent(str) {
    try {
      return decodeURIComponent(str);
    } catch {
      return null;
    }
  }

  function sidecarShimScript(portStr) {
    const prefix = `${SIDECAR_PREFIX}${portStr}`;
    return `<script data-agy-sidecar-proxy>(function(){var P=${safeJsonForScript(prefix)};function rw(u){if(typeof u!=="string"||!u)return u;if(u===P||u.indexOf(P+"/")===0)return u;if(u.charAt(0)==="/"&&u.charAt(1)!=="/")return P+u;var o=location.origin;if(u.indexOf(o+"/")===0&&u.indexOf(o+P+"/")!==0)return o+P+u.slice(o.length);return u}var _f=window.fetch;if(typeof _f==="function"){window.fetch=function(input,init){try{if(typeof input==="string"){input=rw(input)}else if(input instanceof URL){var s=rw(input.href);if(s!==input.href)input=new URL(s)}else if(input&&typeof input==="object"&&typeof input.url==="string"){var s2=rw(input.url);if(s2!==input.url)input=new Request(s2,input)}}catch(e){}return _f.call(this,input,init)}}var _xo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var a=Array.prototype.slice.call(arguments);try{if(typeof u==="string")a[1]=rw(u);else if(u instanceof URL)a[1]=rw(u.href)}catch(e){}return _xo.apply(this,a)};if(typeof window.EventSource==="function"){var _ES=window.EventSource;window.EventSource=function(u,cfg){var s=typeof u==="string"?rw(u):(u instanceof URL?rw(u.href):u);return arguments.length>1?new _ES(s,cfg):new _ES(s)};window.EventSource.prototype=_ES.prototype}if(typeof window.WebSocket==="function"){var _WS=window.WebSocket;window.WebSocket=function(u,proto){var s=typeof u==="string"?u:(u instanceof URL?u.href:u);try{var parsed=new URL(s,location.href);if(parsed.host===location.host&&parsed.pathname.indexOf(P+"/")!==0){parsed.pathname=P+parsed.pathname;s=parsed.href}}catch(e){}return arguments.length>1?new _WS(s,proto):new _WS(s)};window.WebSocket.prototype=_WS.prototype}function patchProp(proto,prop){try{var d=Object.getOwnPropertyDescriptor(proto,prop);if(!d||!d.set)return;Object.defineProperty(proto,prop,{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){return d.set.call(this,typeof v==="string"?rw(v):v)}})}catch(e){}}patchProp(HTMLImageElement.prototype,"src");patchProp(HTMLScriptElement.prototype,"src");patchProp(HTMLLinkElement.prototype,"href");patchProp(HTMLAnchorElement.prototype,"href");patchProp(HTMLSourceElement.prototype,"src");var _sa=Element.prototype.setAttribute;Element.prototype.setAttribute=function(k,v){if(typeof k==="string"&&typeof v==="string"){var kl=k.toLowerCase();if((kl==="src"||kl==="href"||kl==="action")&&v.charAt(0)==="/"&&v.charAt(1)!=="/")v=rw(v)}return _sa.call(this,k,v)}})();</script>`;
  }

  function rewriteSidecarHtml(html, portStr) {
    const prefix = `${SIDECAR_PREFIX}${portStr}/`;
    let out = html.replace(/\b(src|href|action)=(["'])\/(?!\/|__sidecar\/)/gi, `$1=$2${prefix}`);
    const shim = sidecarShimScript(portStr);
    if (/<head(?:\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<head(?:\s[^>]*)?>/i, (m) => m + shim);
    } else {
      out = shim + out;
    }
    return out;
  }

  function rewriteSidecarCss(css, portStr) {
    const prefix = `${SIDECAR_PREFIX}${portStr}/`;
    return css.replace(/url\(\s*(["']?)\/(?!\/|__sidecar\/)/gi, `url($1${prefix}`);
  }

  function resolveThemeMetaFromReq(req) {
    const cookies = parseCookies(req);
    const raw = String(cookies.agy_lan_theme || '').trim().toLowerCase();
    if (raw && Object.prototype.hasOwnProperty.call(THEME_BG_MAP, raw)) {
      return { theme: raw, bg: THEME_BG_MAP[raw], dark: raw === 'hearth' };
    }
    const hour = new Date().getHours();
    if (hour >= 7 && hour < 17) return { theme: 'morning', bg: THEME_BG_MAP.morning, dark: false };
    if (hour >= 17 && hour < 21) return { theme: 'sunset', bg: THEME_BG_MAP.sunset, dark: false };
    return { theme: 'hearth', bg: THEME_BG_MAP.hearth, dark: true };
  }

  function headBootstrapParts(current, enableKit, req) {
    const themeMeta = resolveThemeMetaFromReq(req);
    const metaColor = enableKit ? themeMeta.bg : '#ffffff';
    const pwaMeta = `<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"><meta name="theme-color" content="${metaColor}" data-agy-orig-theme-color="#ffffff"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="mobile-web-app-capable" content="yes"><link rel="apple-touch-icon" href="/__lan_icons/icon-192.png">`;
    const themeBootScript = enableKit
      ? `<script data-agy-phone-theme-boot>(function(){try{if(new URLSearchParams(location.search).get("kit")==="0")return;var root=document.documentElement;window.__AGY_ORIG_HOST_STATE__={hadDark:root.classList.contains("dark"),colorScheme:root.style.colorScheme||"",themeColor:"#ffffff"};var P={morning:{bg:"#F6F1E7",dark:false},sunset:{bg:"#EDE3D3",dark:false},hearth:{bg:"#16130F",dark:true},bamboo:{bg:"#E3EBDD",dark:false}};var prefs={};try{prefs=JSON.parse(localStorage.getItem("agy_phone_kit_prefs_v1")||"{}")||{}}catch(e){}var mobile=window.innerWidth<=720;var mode=prefs.theme;if(!mode)mode=mobile?"auto":"native";if(mode==="native")return;var key=mode;if(mode==="auto"){var h=new Date().getHours();key=(h>=7&&h<17)?"morning":(h>=17&&h<21)?"sunset":"hearth"}var info=P[key];if(!info)return;root.dataset.agyTheme=key;root.style.colorScheme=info.dark?"dark":"light";root.style.backgroundColor=info.bg;if(info.dark){root.classList.add("dark")}else{root.classList.remove("dark")}var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute("content",info.bg);var ec=Math.max(0,Math.min(45,Number(prefs.eyecare)||0));if(ec>0)root.style.setProperty("--agy-pk-eyecare-opacity",(ec/100).toFixed(2));var rs=Number(prefs.readSize);if(rs>=15&&rs<=21){root.dataset.agyReadActive="1";root.style.setProperty("--agy-pk-read-size",rs+"px")}var rlh=Number(prefs.readLh);if(rlh>=1.4&&rlh<=2.2){root.dataset.agyReadActive="1";root.style.setProperty("--agy-pk-read-lh",String(rlh))}if(prefs.readFont==="serif"){root.dataset.agyReadActive="1";root.dataset.agyReadFont="serif"}}catch(e){}})();</script>`
      : '';
    const coreScript = `<script data-agy-phone-core>window.__APP_CONFIG__=window.__APP_CONFIG__||{};window.__APP_CONFIG__.csrfToken=${safeJsonForScript(current.token)};window.__AGY_PHONE_META__=${safeJsonForScript({ generation: current.generation, kitEnabled: enableKit, kitVer: KIT_VER })};try{localStorage.setItem('agy_session_csrf_token',window.__APP_CONFIG__.csrfToken)}catch(e){};(function(){var scfOk=null;try{var ac=typeof AbortController==="function"?new AbortController():null;var st=ac?setTimeout(function(){ac.abort()},1200):null;fetch("https://test-h1023759661.scf.usercontent.goog/test-product/shim.html",{mode:"no-cors",credentials:"omit",signal:ac?ac.signal:undefined}).then(function(){scfOk=true;window.__AGY_SCF_REACHABLE__=true;if(st)clearTimeout(st)}).catch(function(){scfOk=false;window.__AGY_SCF_REACHABLE__=false;if(st)clearTimeout(st)})}catch(e){scfOk=false;window.__AGY_SCF_REACHABLE__=false}function isScfMcp(v){return typeof v==="string"&&v.indexOf("https://")===0&&v.indexOf(".scf.usercontent.goog/antigravity-mcp-app/")>8}function rwSidecar(v){if(typeof v!=="string"||!v)return v;if(scfOk===false&&isScfMcp(v)){throw new Error("SafeContentFrame unreachable on LAN")}try{var u=new URL(v,location.href);var h=u.hostname.toLowerCase();if(u.protocol==="http:"&&(h==="localhost"||h==="127.0.0.1"||h==="::1"||h==="[::1]")&&u.port){if(u.port===location.port&&(location.hostname==="localhost"||location.hostname==="127.0.0.1"||location.hostname==="[::1]"))return v;var p=u.pathname&&u.pathname!==""?u.pathname:"/";return location.origin+"/__sidecar/"+u.port+p+u.search+u.hash}}catch(e){}return v}try{var d=Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,"src");if(d&&d.set){Object.defineProperty(HTMLIFrameElement.prototype,"src",{configurable:true,enumerable:d.enumerable,get:d.get,set:function(v){return d.set.call(this,rwSidecar(v))}})}}catch(e){}try{var _sa=HTMLIFrameElement.prototype.setAttribute;HTMLIFrameElement.prototype.setAttribute=function(k,v){if(typeof k==="string"&&k.toLowerCase()==="src"&&typeof v==="string")v=rwSidecar(v);return _sa.call(this,k,v)}}catch(e){}if("serviceWorker"in navigator&&window.isSecureContext){navigator.serviceWorker.register("/__lan_kit/sw.js",{scope:"/"}).catch(function(){})}})();</script>`;
    const kitEndTags = enableKit
      ? `<link rel="stylesheet" href="/__lan_kit/phone.css?v=${KIT_VER}"><script defer src="/__lan_kit/phone.js?v=${KIT_VER}"></script>`
      : `<script data-agy-phone-fallback>(function(){var g=${safeJsonForScript(current.generation)},busy=false;async function c(){if(busy||document.hidden)return;busy=true;try{var ctl=new AbortController(),t=setTimeout(function(){ctl.abort()},5000);try{var r=await fetch('/__lan_health',{cache:'no-store',credentials:'same-origin',signal:ctl.signal});if(r.ok){var s=await r.json();if(s.ready&&s.generation!==g)location.reload()}}finally{clearTimeout(t)}}catch(e){}finally{busy=false}}setInterval(c,20000)})();</script>`;
    return { headStart: pwaMeta + themeBootScript + coreScript, headEnd: kitEndTags };
  }

  function unavailable(res) {
    if (res.headersSent) return res.end();
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': '5' });
    res.end(
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="5"><title>反重力手机入口</title><body style="margin:0;min-height:100vh;background:#111318;color:#f3ede6;font-family:-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;padding:24px"><div style="max-width:340px;text-align:center"><h2>正在连接电脑上的反重力…</h2><p style="color:#b8b2aa;font-size:14px;line-height:1.6">每 5 秒自动重试。请保持 Mac 联网且已登录桌面。</p></div></body></html>',
    );
  }


  return {
    rewriteSidecarHtml, rewriteSidecarCss, resolveThemeMetaFromReq, headBootstrapParts, unavailable,
    safeDecodeURIComponent
  };
}

module.exports = { createPwaHtml };
