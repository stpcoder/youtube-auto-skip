const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const json = file => JSON.parse(read(file));
function harness() {
  const context = vm.createContext({ URL, console });
  vm.runInContext(read('general/policy.js'), context);
  return { context, run: s => vm.runInContext(s, context), policy: vm.runInContext("globalThis.__YAS_GENERAL_POLICY_V3__", context) };
}
test('hostname matching respects boundaries and paused parent sites', () => {
  const { policy: p } = harness();
  assert.equal(p.hostMatches('sub.example.org','example.org'), true);
  assert.equal(p.hostMatches('notexample.org','example.org'), false);
  assert.equal(p.enabled('sub.example.org',{ disabledSites:['example.org'] }), false);
  assert.equal(p.enabled('other.org',{ disabledSites:['example.org'] }), true);
  assert.equal(p.enabled('other.org',{ globalEnabled:false }), false);
});
test('site checklist defaults on and each category inherits independently',()=>{
  const p=harness().policy, plain=value=>JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(p.features('news.example')),{providers:true,banners:true,popups:true});
  const settings={siteFeatures:{'news.example':{providers:false,popups:false},'video.news.example':{popups:true},'other.example':{banners:false},'invalid/host':{providers:false}}};
  assert.deepEqual(plain(p.features('video.news.example',settings)),{providers:false,banners:true,popups:true});
  assert.deepEqual(plain(p.features('notnews.example',settings)),{providers:true,banners:true,popups:true});
  assert.deepEqual(plain(p.features('news.example',{siteFeatures:{'news.example':{providers:'false',banners:null}}})),{providers:true,banners:true,popups:true});
  for(const master of [{globalEnabled:false},{disabledSites:['news.example']}])assert.deepEqual(plain(p.features('video.news.example',{...settings,...master})),{providers:false,banners:false,popups:false});
  assert.deepEqual(plain(p.featurePreferences('news.example',{...settings,globalEnabled:false})),{providers:false,banners:true,popups:false});
});
test('provider network exceptions respect children without overriding master site pauses',()=>{
  const p=harness().policy, plain=value=>JSON.parse(JSON.stringify(value));
  const settings={siteFeatures:{'news.example':{providers:false},'video.news.example':{providers:true},'other.example':{banners:false,popups:false}}};
  assert.deepEqual(plain(p.networkExceptions(settings)),[{domain:'news.example',excluded:['video.news.example']}]);
  const paused=p.networkExceptions({...settings,disabledSites:['news.example']});
  assert.ok(paused.every(r=>r.excluded.length===0));
});
test('ad URL matching does not match path strings, spoofed suffixes or protocols', () => {
  const p = harness().policy, hosts = new Set(['ads.example.org']);
  for (const u of ['https://ads.example.org/a','https://a.ads.example.org/a','//ads.example.org/a']) assert.equal(p.adUrl(u,'https://safe.org/',hosts),true);
  for (const u of ['https://ads.example.org.safe.org/','https://safe.org/ads.example.org','javascript:alert(1)','about:blank',null,{}]) assert.equal(p.adUrl(u,'https://safe.org/',hosts),false);
});
test('cosmetic rules respect domain inclusions and exclusions', () => {
  const p = harness().policy;
  assert.equal(p.domainRule('a.example.org',['example.org','~excluded.org']),true);
  assert.equal(p.domainRule('a.excluded.org',['~excluded.org']),false);
  assert.equal(p.domainRule('other.org',['example.org']),false);
  assert.equal(p.domainRule('other.org',[]),true);
});
function guard(enabled = true) {
  const h = harness();
  h.run(`window=globalThis; location={href:'https://safe.org/page'}; events={}; calls=[];
    addEventListener=(n,f)=>events[n]=f;
    document={documentElement:{dataset:{}},addEventListener:(n,f)=>events[n]=f};
    open=function(...args){calls.push({self:this,args});return 'native-window'};
    globalThis.__YAS_GENERAL_DATA_V3__={popupHosts:['ads.example.org']};`);
  h.run(read('general/popup-guard.js'));
  if(enabled) h.run(`events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:true}})`);
  return h;
}
test('popup guard starts inactive until site preferences arrive', () => {
  const h=guard(false);
  assert.equal(h.run(`open('https://ads.example.org/')`),'native-window');
  assert.equal(h.run(`window[Symbol.for('yas.general.popup')].blockedOpen`),0);
});
test('known advertising window.open is blocked; normal opens preserve features and result', () => {
  const h=guard();
  assert.equal(h.run(`open('https://ads.example.org/a','_blank','width=600')`),null);
  assert.equal(h.run(`open('https://accounts.example.org/login','auth','width=600')`),'native-window');
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(calls[0].args)')),['https://accounts.example.org/login','auth','width=600']);
  assert.equal(h.run(`window[Symbol.for('yas.general.popup')].blockedOpen`),1);
});
test('object arguments are passed to native open without coercion; duplicate injection is inert', () => {
  const h=guard();
  h.run(`coercions=0; argument={toString(){coercions++;return 'https://safe.org/'}}; open(argument); wrapped=open;`);
  assert.equal(h.run('coercions'),0);
  assert.equal(h.run('calls[0].args[0]===argument'),true);
  h.run(read('general/popup-guard.js'));
  assert.equal(h.run('open===wrapped'),true);
});
test('site pause restores normal opening; foreign-source messages cannot toggle', () => {
  const h=guard();
  h.run(`events.message({source:{},data:{type:'YAS_GENERAL_STATE',enabled:false}})`);
  assert.equal(h.run(`open('https://ads.example.org/')`),null);
  h.run(`events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:false}})`);
  assert.equal(h.run(`open('https://ads.example.org/')`),'native-window');
});
test('recu player sign-in timer is suppressed only while popup protection is enabled', () => {
  const h=harness();
  h.run(`window=globalThis;location={href:'https://recu.me/video',hostname:'recu.me'};events={};timers=[];
    addEventListener=(n,f)=>events[n]=f;document={documentElement:{dataset:{}},addEventListener:(n,f)=>events[n]=f};
    open=()=>null;setTimeout=(fn,delay,...args)=>{timers.push({fn,delay,args});return 42};
    globalThis.__YAS_GENERAL_DATA_V3__={popupHosts:[]};`);
  h.run(read('general/popup-guard.js'));
  h.run(`events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:true}});
    callback=function(){window.location='/account/signin?url=abc123'};
    result=setTimeout(callback,40000); timers[0].fn();`);
  assert.equal(h.run('result'),42);
  assert.equal(h.run('location.hostname'),'recu.me');
  h.run(`setTimeout(callback,1000);other=function(){window.location='/account/profile'};setTimeout(other,1000);
    events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:false}});setTimeout(callback,40000)`);
  assert.equal(h.run('timers[1].fn===callback'),false);
  assert.equal(h.run('timers[2].fn===other'),true);
  assert.equal(h.run('timers[3].fn===callback'),true);
});
test('only ad links opening a new window are intercepted', () => {
  const h=guard();
  h.run(`prevented=0; stopped=0; anchor={href:'https://ads.example.org/',target:'_blank'};
    event={target:{closest:()=>anchor},preventDefault(){prevented++},stopImmediatePropagation(){stopped++}};
    events.click(event); anchor.target=''; events.click(event); anchor.target='_blank';anchor.href='https://safe.org/';events.click(event);`);
  assert.equal(h.run('prevented'),1); assert.equal(h.run('stopped'),1);
});
test('compiled DNR rules are bounded, uniquely identified, valid and YouTube-excluded', () => {
  const rules=json('filters/network.json');
  assert.ok(rules.length>1000 && rules.length<=30000);
  assert.equal(new Set(rules.map(r=>r.id)).size,rules.length);
  assert.ok(rules.filter(r=>r.condition.regexFilter).length<=1000);
  for (const r of rules) {
    assert.ok(Number.isInteger(r.id) && r.id>0);
    assert.ok(['block','allow','allowAllRequests'].includes(r.action.type));
    assert.ok(r.condition.excludedInitiatorDomains.includes('youtube.com'));
    assert.ok(!(r.condition.resourceTypes && r.condition.excludedResourceTypes));
    if (r.action.type==='block') assert.ok(r.condition.resourceTypes ? !r.condition.resourceTypes.includes('main_frame') : r.condition.excludedResourceTypes.includes('main_frame'));
  }
});
test('the supplied ad4989 iframe is explicitly covered without blocking image hosting', () => {
  const rule=json('filters/network.json').find(r=>r.id===900001);
  assert.ok(rule.condition.requestDomains.includes('ad.ad4989.co.kr'));
  assert.ok(rule.condition.resourceTypes.includes('sub_frame'));
  const h=harness();h.run(read('general/rule-data.js'));
  const hosts=new Set(h.run("globalThis.__YAS_GENERAL_DATA_V3__.popupHosts"));
  assert.ok(hosts.has('ad.ad4989.co.kr'));
  assert.equal(hosts.has('i.ibb.co'),false);
  assert.equal(hosts.has('pandalive.co.kr'),false);
});
test('source snapshots and attribution metadata match their recorded hashes', () => {
  const crypto=require('node:crypto'), p=json('filters/provenance.json');
  for (const s of p.sources) {
    const file=s.name.toLowerCase()+'.txt';
    assert.equal(crypto.createHash('sha256').update(read('filters/sources/'+file)).digest('hex'),s.sha256);
    if (s.local) assert.equal(s.license,'GPL-3.0-only');
    else assert.match(s.license,/^CC-BY/);
  }
  assert.equal(p.networkRules,json('filters/network.json').length);
  assert.ok(Array.isArray(p.limitations));
  assert.ok(p.conversionErrors > 0, 'unsupported syntax remains explicitly reported');
});
test('Chrome general adblock and YouTube scripts are kept separate', () => {
  const m=json('manifest.json');
  assert.equal(m.version,'3.0.4');
  assert.ok(m.permissions.includes('declarativeNetRequest'));
  for(const c of m.content_scripts.filter(c=>c.js.some(f=>f.startsWith('general/')))) assert.ok(c.exclude_matches.some(p=>p.includes('youtube.com')));
});
test('network-exempt compatibility domains use a high-priority frame allow rule',()=>{
  const rules=json('filters/network.json'),allow=rules.find(r=>r.id===900002);
  assert.equal(allow.action.type,'allowAllRequests');assert.equal(allow.priority,100000);
  assert.deepEqual(allow.condition.requestDomains,['heye.kr']);assert.ok(allow.condition.resourceTypes.includes('main_frame'));
  for(const r of rules.filter(r=>r.action.type==='block'))assert.ok(r.condition.excludedInitiatorDomains.includes('heye.kr'));
  const site=json('general/site-rules.json').find(rule=>rule.domains.includes('heye.kr'));assert.equal(site.networkExempt,true);assert.equal(site.cosmeticOnly,true);
});
test('each production Chrome world is a single self-contained bundle',()=>{
  const groups=json('manifest.json').content_scripts.filter(c=>c.js.some(f=>f.startsWith('general/')));
  assert.equal(groups.length,2);
  for(const g of groups) {
    assert.equal(g.js.length,1);assert.match(g.js[0],/-bundle\.js$/);
    assert.doesNotMatch(read(g.js[0]),/globalThis\.__YAS_GENERAL_(?:POLICY|DATA|SITE_RULES)_V3__/);
  }
  assert.match(read('background.js'),/importScripts\("general\/worker-bundle\.js"\)/);
});
test('production MAIN popup bundle needs no policy or rule-data file loaded beforehand',()=>{
  const c=vm.createContext({URL,console});
  vm.runInContext(`window=globalThis;location={href:'https://heye.kr/'};events={};calls=[];
    addEventListener=(n,f)=>events[n]=f;document={documentElement:{dataset:{}},addEventListener:(n,f)=>events[n]=f};
    open=(...args)=>{calls.push(args);return 'normal-window'};`,c);
  Object.defineProperty(c,'__YAS_GENERAL_POLICY_V3__',{get(){throw Error('old policy export accessed')}});
  Object.defineProperty(c,'__YAS_GENERAL_DATA_V3__',{get(){throw Error('old data export accessed')}});
  vm.runInContext(read('general/main-bundle.js'),c);
  vm.runInContext(`events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:true}})`,c);
  assert.equal(vm.runInContext(`open('https://ad.ad4989.co.kr/a')`,c),null);
  assert.equal(vm.runInContext(`open('https://heye.kr/board/index.html')`,c),'normal-window');
});
test('known campaign popups are blocked without blocking provider pages or logins',()=>{
  const p=harness().policy,hosts=new Set();
  for(const url of ['https://www.pandalive.co.kr/evt/heye01&5&iframe','https://pandalive.co.kr/evt/heye06&5&iframe'])assert.equal(p.adUrl(url,'https://heye.kr/',hosts),true);
  for(const url of ['https://www.pandalive.co.kr/play/pandacp','https://www.pandalive.co.kr/login','https://www.pandalive.co.kr/evt/heye01-news','https://www.pandalive.co.kr.example.org/evt/heye01&5'])assert.equal(p.adUrl(url,'https://heye.kr/',hosts),false);
});
function domGuard(host, enabled = true) {
  const h = harness();
  h.run(`window=globalThis; location={href:'https://${host}/video/1',hostname:'${host}'}; events={}; calls=[]; clicked=[];
    addEventListener=(n,f)=>events[n]=f;
    document={documentElement:{dataset:{}},addEventListener:(n,f)=>events[n]=f};
    open=function(...args){calls.push(args);return 'native-window'};
    class EventTarget { dispatchEvent(event){ clicked.push(['dispatch',this.href]); return true; } }
    class HTMLElement extends EventTarget { click(){ clicked.push(['click',this.href]); } }
    class HTMLAnchorElement extends HTMLElement { constructor(href,target){ super(); this.tagName='A'; this.href=href; this.target=target; } }
    childOpenCalls=[];
    childWindow={open(...args){childOpenCalls.push(args);return 'child-window'},HTMLElement:class{click(){}},EventTarget:class{dispatchEvent(){return true}}};
    class HTMLIFrameElement {}
    Object.defineProperty(HTMLIFrameElement.prototype,'contentWindow',{configurable:true,get(){return childWindow}});
    Object.defineProperty(HTMLIFrameElement.prototype,'contentDocument',{configurable:true,get(){return {defaultView:childWindow}}});
    globalThis.EventTarget=EventTarget; globalThis.HTMLElement=HTMLElement; globalThis.HTMLIFrameElement=HTMLIFrameElement;
    globalThis.__YAS_GENERAL_DATA_V3__={popupHosts:['ads.example.org']};`);
  h.run(read('general/site-rules.js'));
  h.run(read('general/popup-guard.js'));
  if (enabled) h.run(`events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:true}})`);
  return h;
}
test('detached popunder links activated by script are blocked; ordinary links still work', () => {
  const h = domGuard('safe.org');
  h.run(`new HTMLAnchorElement('https://ads.example.org/x','_blank').click();
    new HTMLAnchorElement('https://ads.example.org/x','_blank').dispatchEvent({type:'click'});
    new HTMLAnchorElement('https://safe.org/next','_blank').click();
    new HTMLAnchorElement('https://ads.example.org/x','').click();`);
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(clicked)')), [['click','https://safe.org/next'],['click','https://ads.example.org/x']]);
  assert.equal(h.run(`window[Symbol.for('yas.general.popup')].blockedLinks`), 2);
});
test('scripted-popup sites block unknown new-tab links and blank popunders', () => {
  const h = domGuard('kissjav.li');
  h.run(`new HTMLAnchorElement('https://random-rotated-domain.example/','_blank').click(); r=open(); r2=open('about:blank');`);
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(clicked)')), []);
  assert.equal(h.run('r'), null);
  assert.equal(h.run('r2'), null);
  assert.equal(h.run('calls.length'), 0);
});
test('window.open taken from a same-origin iframe is guarded too', () => {
  const h = domGuard('kissjav.li');
  assert.equal(h.run(`new HTMLIFrameElement().contentWindow.open('https://random.example/')`), null);
  assert.equal(h.run(`new HTMLIFrameElement().contentDocument.defaultView.open('https://random.example/')`), null);
  assert.equal(h.run('childOpenCalls.length'), 0);
  h.run(`events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:false}})`);
  assert.equal(h.run(`new HTMLIFrameElement().contentWindow.open('https://random.example/')`), 'child-window');
});
test('KVS player ad settings are removed from flashvars and kt_player calls only', () => {
  const h = domGuard('tube.example', false);
  h.run(`flashvars = { video_id: '1', license_code: '$1', video_url: 'https://tube.example/v.mp4', adv_pre_vast: 'https://ads.example.org/vast', adv_post_vast: 'x', skin: 'a' };
    other = { adv_pre_vast: 'kept', title: 'not a KVS config' }; flashvars2 = other;
    received = null; kt_player = function(id, swf, w, h, vars){ received = vars; return 'player'; };
    result = kt_player('kt_player', 'x.swf', '100%', '100%', { video_id: '2', license_code: '$2', adv_pause_html: 'x', volume: '1' });`);
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(Object.keys(flashvars))')), ['video_id','license_code','video_url','skin']);
  assert.equal(h.run('flashvars.video_url'), 'https://tube.example/v.mp4');
  assert.equal(h.run('other.adv_pre_vast'), 'kept');
  assert.equal(h.run('result'), 'player');
  assert.deepEqual(JSON.parse(h.run('JSON.stringify(received)')), { video_id: '2', license_code: '$2', volume: '1' });
});
test('KVS ad settings stay when the site was paused before', () => {
  const h = harness();
  h.run(`window=globalThis; location={href:'https://tube.example/',hostname:'tube.example'}; events={};
    addEventListener=(n,f)=>events[n]=f; document={documentElement:{dataset:{}},addEventListener:(n,f)=>events[n]=f};
    open=()=>'w'; store={__yas_general_paused:'1'};
    localStorage={getItem:k=>store[k]??null,setItem:(k,v)=>store[k]=v,removeItem:k=>delete store[k]};
    globalThis.__YAS_GENERAL_DATA_V3__={popupHosts:[]};`);
  h.run(read('general/popup-guard.js'));
  h.run(`flashvars = { video_id: '1', license_code: '$1', adv_pre_vast: 'v' };`);
  assert.equal(h.run('flashvars.adv_pre_vast'), 'v');
  h.run(`events.message({source:window,data:{type:'YAS_GENERAL_STATE',enabled:true}})`);
  assert.equal(h.run('flashvars.adv_pre_vast'), undefined);
  assert.equal(h.run('store.__yas_general_paused'), undefined);
});
