/* FN header navigation accessibility 1.0.9. */
(() => {
  'use strict';
  const READY='data-fn-header-hover-a11y', DISMISSED='data-fn-header-dismissed';
  const root=document.documentElement;
  if(root.getAttribute(READY)==='1.0.0')return;
  const states=new WeakMap(), entries=new Set(), observed=new WeakSet();
  let queued=false;
  function shown(node){
    if(!node||!node.isConnected)return false;
    const rect=node.getBoundingClientRect();if(rect.width<=0||rect.height<=0)return false;
    for(let current=node;current&&current.nodeType===1;current=current.parentElement){const style=getComputedStyle(current);if(style.display==='none'||style.visibility==='hidden'||Number(style.opacity||1)<=0.02)return false;}
    return true;
  }
  function hovering(state){return state.folder.matches(':hover');}
  function writeExpanded(state,value){if(state.button.getAttribute('aria-expanded')!==String(value))state.button.setAttribute('aria-expanded',String(value));}
  function clearTemporary(state){if(state.temporaryReported){state.temporaryReported=false;writeExpanded(state,false);}}
  function sync(state){
    if(!state.folder.isConnected){entries.delete(state);return;}
    if(state.actionPending)return;
    if(state.folder.getAttribute(DISMISSED)==='true'){writeExpanded(state,false);return;}
    const visible=shown(state.panel),expanded=state.button.getAttribute('aria-expanded')==='true';
    if(visible&&!expanded){state.temporaryReported=true;writeExpanded(state,true);}
    else if(!visible&&expanded){state.temporaryReported=false;writeExpanded(state,false);}
  }
  function afterNative(state,action){
    state.actionPending=true;
    requestAnimationFrame(()=>{state.actionPending=false;if(state.folder.isConnected)action();schedule();});
  }
  function dismiss(state){
    state.temporaryReported=false;state.folder.setAttribute(DISMISSED,'true');writeExpanded(state,false);
    if(state.folder.contains(document.activeElement))state.button.focus({preventScroll:true});
    if(!hovering(state))state.folder.removeAttribute(DISMISSED);
  }
  function wire(folder){
    if(states.has(folder))return;
    const button=folder.querySelector(':scope > button.header-nav-folder-title');
    const panel=folder.querySelector(':scope > .header-nav-folder-content');
    if(!button||!panel||!panel.id||button.getAttribute('aria-controls')!==panel.id)return;
    const state={folder,button,panel,temporaryReported:false,actionPending:false};states.set(folder,state);entries.add(state);
    folder.addEventListener('pointerenter',schedule);
    folder.addEventListener('pointerleave',()=>{folder.removeAttribute(DISMISSED);if(!panel.contains(document.activeElement))clearTemporary(state);schedule();});
    folder.addEventListener('focusin',schedule);
    folder.addEventListener('focusout',event=>{
      if(!folder.contains(event.relatedTarget)){clearTemporary(state);if(!hovering(state))folder.removeAttribute(DISMISSED);}
      else if(!panel.contains(event.relatedTarget)&&!hovering(state))clearTemporary(state);
      schedule();
    });
    button.addEventListener('click',()=>{
      if(folder.getAttribute(DISMISSED)!=='true')return;
      state.temporaryReported=false;
      // The provider click only prevents navigation. Reset our own dismissal;
      // existing hover CSS and the observed native keyboard state still decide visibility.
      afterNative(state,()=>folder.removeAttribute(DISMISSED));
    },true);
  }
  const observer=new MutationObserver(()=>schedule());
  function discover(){
    for(const header of document.querySelectorAll('header')){
      if(!observed.has(header)){observed.add(header);observer.observe(header,{subtree:true,childList:true,attributes:true,attributeFilter:['class','style','hidden','aria-expanded']});}
      for(const folder of header.querySelectorAll('.header-display-desktop .header-nav-item--folder'))wire(folder);
    }
  }
  function schedule(){if(queued)return;queued=true;requestAnimationFrame(()=>{queued=false;discover();for(const state of entries)sync(state);});}
  window.addEventListener('keydown',event=>{
    const code=event.code||(event.key===' '?'Space':event.key);
    if(code==='Escape'){
      for(const state of entries)if(shown(state.panel)&&(state.folder.contains(document.activeElement)||hovering(state)))afterNative(state,()=>dismiss(state));
    }else if(code==='Enter'||code==='Space'){
      for(const state of entries)if(document.activeElement===state.button){
        const wasVisible=shown(state.panel),wasDismissed=state.folder.getAttribute(DISMISSED)==='true';state.temporaryReported=false;
        afterNative(state,()=>{
          if(state.button.getAttribute('aria-expanded')==='true')state.folder.removeAttribute(DISMISSED);
          else if(wasVisible||wasDismissed)state.folder.setAttribute(DISMISSED,'true');
        });
      }
    }
  },true);
  window.addEventListener('resize',()=>{for(const state of entries)if(state.temporaryReported&&!hovering(state)&&!state.panel.contains(document.activeElement))clearTemporary(state);schedule();});
  window.addEventListener('pageshow',schedule);
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',()=>{discover();schedule();},{once:true});
  else{discover();schedule();}
  root.setAttribute(READY,'1.0.0');
})();

// Fit visitor portraits and linked regional cards, including newly created species.
(() => {
  const path = window.location?.pathname;
  const region = /^\/wildlife\/(heimische-tierwelt|costarica|island|afrika)(?:\/([a-z0-9-]+))?\/?$/.exec(path);
  if (!region || window.self !== window.top || !/^(?:www\.)?fnwildlifetravel\.de$/.test(window.location.hostname)
      || typeof window.requestAnimationFrame !== 'function') return;
  function start() {
    const main = document.querySelector('main#page');
    if (!main || document.body.matches('.sqs-edit-mode-active,.sqs-edit-mode')) return;
    const portrait = !!region[2];
    const headings = portrait
      ? [main.querySelector('section.page-section')?.querySelector('.sqs-html-content :is(h1,h2,h3)')].filter(Boolean)
      : [...main.querySelectorAll('li.list-item h2.list-item-content__title')].filter(h => {
          const link = h.closest('li').querySelector('a[href*="/wildlife/"]');
          return link?.origin === window.location.origin &&
            link.pathname.startsWith('/wildlife/' + region[1] + '/') &&
            /^\/wildlife\/[^/]+\/[a-z0-9-]+\/?$/.test(link.pathname);
        });
    const info = portrait && main.querySelector('#species-info');
    let pending = false;
    function fit() {
      pending = false;
      if (window.location.pathname !== path) return;
      for (const h of headings) {
        h.style.removeProperty('--fn-fit-size');
        h.removeAttribute('data-fn-fit');
        h.setAttribute('data-fn-measure', '');
      }
      const sizes = headings.map(h => {
        const width = h.clientWidth, needed = h.scrollWidth;
        if (!width || needed <= width) return null;
        const size = parseFloat(window.getComputedStyle(h).fontSize);
        return Math.min(size, Math.max(portrait ? 17 : 13, Math.floor(size * width / needed * 9.7) / 10));
      });
      headings.forEach((h, i) => {
        h.removeAttribute('data-fn-measure');
        if (sizes[i]) {
          h.style.setProperty('--fn-fit-size', sizes[i] + 'px');
          h.setAttribute('data-fn-fit', '');
        }
      });
      if (info) {
        const rows = [...info.querySelectorAll('.species-info-row')];
        for (const row of rows) row.removeAttribute('data-fn-stack');
        const spills = row => [...row.children].some(el => el.clientWidth && el.scrollWidth > el.clientWidth);
        info.removeAttribute('data-fn-compact');
        if (rows.some(spills)) info.setAttribute('data-fn-compact', '');
        const wide = rows.filter(spills);
        for (const row of wide) row.setAttribute('data-fn-stack', '');
      }
    }
    function schedule() {
      if (!pending) {
        pending = true;
        window.requestAnimationFrame(fit);
      }
    }
    if (info) new MutationObserver(schedule).observe(info, {childList:true, subtree:true, characterData:true});
    window.addEventListener('resize', schedule, {passive:true});
    window.addEventListener('pageshow', schedule);
    document.fonts?.ready.then(schedule);
    document.fonts?.addEventListener?.('loadingdone', schedule);
    schedule();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once:true});
  else start();
})();

// Restore the keyboard origin after the native gallery closes, including after slide changes.
(() => {
  if (window.self !== window.top || !/^(?:www\.)?fnwildlifetravel\.de$/.test(window.location?.hostname)
      || !/^\/(reisen|wildlife)\//.test(window.location.pathname) || !document.addEventListener) return;
  let pending = null;
  document.addEventListener('keydown', event => {
    pending = event.key === 'Enter' && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
      ? event.target.closest?.('main a.gallery-grid-lightbox-link') : null;
  }, true);
  document.addEventListener('pointerdown', () => { pending = null; }, true);
  document.addEventListener('focusin', event => {
    const origin = pending;
    pending = null;
    if (!origin) return;
    const dialog = event.target.closest?.('.gallery-lightbox[role="dialog"]');
    if (!dialog) return;
    const observer = new MutationObserver(() => {
      if (dialog.getAttribute('data-open') !== 'false') return;
      observer.disconnect();
      requestAnimationFrame(() => {
        if (origin.isConnected && dialog.getAttribute('data-open') === 'false'
            && (document.activeElement === document.body || dialog.contains(document.activeElement))) {
          origin.focus();
        }
      });
    });
    observer.observe(dialog, { attributes: true, attributeFilter: ['data-open'] });
  }, true);
})();

// Keep Squarespace's typography and Fluid Engine grid. Expose a single page
// title to assistive technology only on the reviewed visitor templates.
(() => {
  const location = window.location;
  if (!location || window.self !== window.top || !/^(?:www\.)?fnwildlifetravel\.de$/.test(location.hostname)
      || !/^\/(?:reisen\/|wildlife\/|about\/?$|contact\/?$|impressum\/?$|spenden\/?$)/.test(location.pathname)) return;
  function setHeadingLevels() {
    if (document.body.matches('.sqs-edit-mode-active,.sqs-edit-mode')) return;
    const mains = document.querySelectorAll('main#page');
    if (mains.length !== 1) return;
    const main = mains[0], first = main.querySelector('section.page-section');
    const path = location.pathname.replace(/\/$/, '');
    if (path === '/wildlife/costarica/agalychniscallidryas') {
      // Reviewed regional description, without competition details.
      const describe = img => {
        if (!/^(?:_7R54411\.jpg)?$/i.test(img.getAttribute('alt') || '')) return;
        const url = img.getAttribute('data-src') || img.getAttribute('src') || '';
        if (/\/_7R54411\.jpg(?:[?#]|$)/i.test(url))
          img.alt = 'Ein Rotaugenlaubfrosch sitzt auf einem dunkelgrünen Blatt.';
      };
      for (const img of main.querySelectorAll('a.gallery-grid-lightbox-link img')) describe(img);
      document.addEventListener('load', event => {
        if (event.target.matches?.('.gallery-lightbox img, a.gallery-grid-lightbox-link img')) describe(event.target);
      }, true);
    }
    if (path === '/reisen/uebersicht' || path === '/wildlife/uebersicht') {
      const travel = path.startsWith('/reisen/');
      const nodes = [...main.querySelectorAll('h1,h2,h3,h4,h5,h6')];
      const intro = nodes[0];
      if (intro?.tagName !== 'H4' || nodes.some(n => n.matches('[role],[aria-level],[contenteditable]'))) return;
      const titles = nodes.filter(n => n.tagName === 'H1' && !n.querySelector('svg') &&
        !/^In Arbeit$/i.test(n.textContent.trim()));
      if (travel ? !titles.length || titles.some(n => !/^20[0-9]{2}$/.test(n.textContent.trim()))
          : titles.length !== 1 || titles[0].textContent.trim() !== 'Wildlife') return;
      if (travel) {
        intro.setAttribute('aria-level', '1');
        intro.setAttribute('aria-label', 'Reisen – ' + intro.textContent.trim());
      } else intro.setAttribute('role', 'none');
      for (const node of nodes.slice(1)) {
        if (node.tagName === 'H1' && !titles.includes(node)) {
          if (node.querySelector('svg')) node.setAttribute('aria-hidden', 'true');
          else node.setAttribute('role', 'none');
        } else if (travel) node.setAttribute('aria-level', node.tagName === 'H1' ? '2' : '3');
      }
      return;
    }
    if (document.querySelector('h1,[role="heading"][aria-level="1"]')) return;
    const headings = [...main.querySelectorAll('h2,h3,h4,h5,h6')];
    const title = headings[0];
    if (/^\/spenden\/?$/.test(location.pathname)) {
      // The visible quotation is split across three native blocks, including the dash.
      if (headings.map(h => h.tagName).join() !== 'H3,H3,H3,H3,H4,H4'
          || headings.some((h,i) => first?.contains(h) !== (i < 3) || h.matches('[role],[aria-level]')
            || h.closest('[hidden],[aria-hidden="true"],[contenteditable]'))) return;
      const words = headings.map(h => h.textContent.trim());
      if (words[0] !== '“Ihre Hilfe ist unser Antrieb' || words[1] !== '-' || words[2] !== 'Gemeinsam die Welt erleben”'
          || !/^Vielen Dank!$/i.test(words[4]) || words[5] !== 'Wir schätzen Ihre Unterstützung sehr!') return;
      // The old layout put the dash in the second line or hid it on phones.
      const dash = headings[1];
      const quote = dash.parentElement;
      if (quote?.matches('#block-488d21a166f51004def2 .sqs-html-content')
          && quote.contains(title) && quote.contains(headings[2])) {
        quote.style.setProperty('display', 'grid', 'important');
        quote.style.gridTemplateColumns = 'minmax(0, 1fr)';
        quote.style.alignItems = 'center';
        quote.style.justifyItems = 'stretch';
        // Squarespace can cap the scaled line below the available tablet width.
        for (const line of quote.querySelectorAll(':scope > .sqsrte-scaled-text-container')) {
          line.style.justifyContent = 'center';
        }
        quote.style.rowGap = 'clamp(4px, 1.65vw, 32px)';
        dash.style.setProperty('display', 'block', 'important');
        dash.style.gridArea = '2 / 1';
        dash.style.justifySelf = 'center';
        dash.style.alignSelf = 'center';
        dash.style.translate = 'none';
        dash.style.margin = '0';
        quote.lastElementChild.style.gridArea = '3 / 1';
      }
      title.setAttribute('aria-level', '1');
      title.setAttribute('aria-label', 'Ihre Hilfe ist unser Antrieb – Gemeinsam die Welt erleben');
      for (const h of headings.slice(1,3)) h.setAttribute('aria-hidden', 'true');
      for (const h of headings.slice(3,5)) h.setAttribute('aria-level', '2');
      const thanks = headings[4].querySelector('strong');
      if (thanks?.textContent === 'Vielen dank!') thanks.textContent = 'Vielen Dank!';
      headings[5].setAttribute('role', 'none');
      return;
    }
    if (!title || !first?.contains(title) || !title.textContent.trim()
        || (!/^\/impressum\/?$/.test(location.pathname) && headings.slice(1).some(node => first.contains(node)))
        || headings.some(node => node.matches('[role],[aria-level]') || node.closest('[hidden],[aria-hidden="true"],[contenteditable]'))) return;
    const species = /^\/wildlife\/[^/]+\/[^/]+\/?$/.test(location.pathname);
    if (species && (title.tagName !== 'H3' || headings.slice(1).some(node => node.tagName !== 'H4'))) return;
    if (!species && !['H2', 'H3'].includes(title.tagName)) return;
    title.setAttribute('aria-level', '1');
    for (const node of headings.slice(1)) {
      if (species || node.tagName === title.tagName) node.setAttribute('aria-level', '2');
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setHeadingLevels, { once: true });
  else setHeadingLevels();
})();
