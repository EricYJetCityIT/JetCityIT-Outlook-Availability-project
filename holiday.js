// TEMPORARY Christmas theme (see holiday.css). On through 30 December 2026, Seattle time; from the 31st the site
// looks as it did before, with no new deploy needed. Cosmetic only.
(function(){
  var LAST_DAY='2026-12-30';
  function seattleDay(){
    try{
      var p={}; new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).forEach(function(x){ p[x.type]=x.value; });
      return p.year+'-'+p.month+'-'+p.day;
    }catch(_){ var d=new Date(); return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0'); }
  }
  var root=document.documentElement;
  function apply(){ root.classList.toggle('xmas',seattleDay()<=LAST_DAY); }
  apply();
  if(!root.classList.contains('xmas')) return;
  document.addEventListener('DOMContentLoaded',function(){
    var page=document.querySelector('.page'), tabs=page&&page.querySelector('.tabs');
    if(page){ var g=document.createElement('div'); g.className='xmas-garland'; g.setAttribute('aria-hidden','true'); page.parentNode.insertBefore(g,page); }
    if(tabs){ var t=document.createElement('div'); t.className='xmas-greet'; t.textContent='Happy Holidays from Jet City IT'; tabs.parentNode.insertBefore(t,tabs); }
  });
  // A page left open over midnight on the 30th goes back to normal by itself.
  setInterval(apply,5*60*1000);
  document.addEventListener('visibilitychange',apply);
})();
