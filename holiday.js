// Site themes (see holiday.css). Which theme is on comes from the server (GET /api/theme, set on Manager view > Themes);
// this file applies it, keeps the last answer on the device so the page opens already dressed, and honours each
// person's "Holiday decorations: Off". Dates are Seattle days. Cosmetic only.
(function(){
  var KEY='jc-holiday', OFF='jc-decor';
  var LOOK={original:{cls:'',greet:''},christmas:{cls:'xmas',greet:'Happy Holidays from Jet City IT'},newyear:{cls:'newyear',greet:'Happy New Year {year} from Jet City IT'},valentine:{cls:'valentine',greet:'Happy Valentine\'s Day from Jet City IT'},stpatricks:{cls:'stpatricks',greet:'Happy St. Patrick\'s Day from Jet City IT'},easter:{cls:'easter',greet:'Happy Easter from Jet City IT'},july4:{cls:'july4',greet:'Happy 4th of July from Jet City IT'},halloween:{cls:'halloween',greet:'Happy Halloween from Jet City IT'}};
  // What the site shows until the server has been heard from: the Christmas theme that was already running.
  var cfg={theme:'christmas',start:'',end:'2026-12-30',upcoming:[]}, preview='', off=false;
  var isDay=function(s){ return s===''||/^\d{4}-\d{2}-\d{2}$/.test(s); };
  function entry(o){ return (o&&LOOK.hasOwnProperty(o.theme)&&isDay(o.start)&&isDay(o.end))?{theme:o.theme,start:o.start,end:o.end}:null; }
  // what was applied, plus any themes saved for a later date
  function read(o){ var c=entry(o); if(c) c.upcoming=(Array.isArray(o.upcoming)?o.upcoming:[]).map(entry).filter(function(u){ return u&&u.start; }); return c; }
  try{ var c=read(JSON.parse(localStorage.getItem(KEY)||'null')); if(c) cfg=c; off=localStorage.getItem(OFF)==='off'; }catch(_){}
  function seattleDay(){
    try{
      var p={}; new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).forEach(function(x){ p[x.type]=x.value; });
      return p.year+'-'+p.month+'-'+p.day;
    }catch(_){ var d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
  }
  // The theme the dates allow today, for everyone.
  function live(){
    var t=seattleDay(), now=function(c){ return (!c.start||t>=c.start)&&(!c.end||t<=c.end); }, hit=null;
    cfg.upcoming.forEach(function(u){ if(now(u)&&(!hit||u.start>hit.start)) hit=u; });
    return hit?hit.theme:now(cfg)?cfg.theme:'original';
  }
  // What this screen shows: a preview wins, then the person's own Off, then the site's theme.
  function shown(){ return preview||(off?'original':live()); }
  var root=document.documentElement, greet=null;
  function apply(){
    var id=shown();
    Object.keys(LOOK).forEach(function(k){ if(LOOK[k].cls) root.classList.toggle(LOOK[k].cls,k===id); });
    if(greet){ var day=seattleDay(); greet.textContent=LOOK[id].greet.replace('{year}',String(Number(day.slice(0,4))+(day.slice(5,7)>='07'?1:0))); }
  }
  apply();
  document.addEventListener('DOMContentLoaded',function(){
    var page=document.querySelector('.page'), tabs=page&&page.querySelector('.tabs');
    if(page){ var g=document.createElement('div'); g.className='xmas-garland'; g.setAttribute('aria-hidden','true'); page.parentNode.insertBefore(g,page); }
    if(tabs){ greet=document.createElement('div'); greet.className='xmas-greet'; tabs.parentNode.insertBefore(greet,tabs); }
    apply();
  });
  // A page left open over a start or end date changes by itself.
  setInterval(apply,5*60*1000);
  document.addEventListener('visibilitychange',apply);
  window.JCTheme={
    set:function(o){ var n=read(o); if(!n) return; cfg=n; try{ localStorage.setItem(KEY,JSON.stringify(n)); }catch(_){} apply(); },
    config:function(){ return read(cfg); },
    live:live, today:seattleDay,
    preview:function(id){ preview=LOOK.hasOwnProperty(id)?id:''; apply(); },
    previewing:function(){ return preview; },
    setOff:function(b){ off=!!b; try{ localStorage.setItem(OFF,off?'off':'on'); }catch(_){} apply(); }
  };
})();
