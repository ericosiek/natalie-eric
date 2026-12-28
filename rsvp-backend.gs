/* ==========================================================================
   NATALIE & ERIC - WEDDING BACKEND
   Google Apps Script bound to the "Natalie & Eric - Wedding RSVPs" sheet.

   It serves three things:
     1. the public site content (schedule, FAQ, meal options)
     2. the guest RSVP flow (last-name lookup, party load, save)
     3. the admin portal at natalie-eric.website/admin

   FIRST TIME SETUP
     1. Project Settings -> Script properties -> add  ADMIN_PASSWORD
     2. Run  setup()  once. It builds every tab and seeds the content.
     3. Deploy > New deployment > Web app, Execute as Me, Access Anyone.
     4. Paste the /exec URL into CONFIG.apiUrl in index.html and admin.

   REDEPLOYING AFTER A CODE CHANGE
     Deploy > Manage deployments > pencil > Version: New version > Deploy.
     That keeps the same URL. "New deployment" mints a new one and breaks
     the site.
   ========================================================================== */

var SH = {
  GUESTS:'Guests', PARTIES:'Parties', CONFIG:'Config', SCHEDULE:'Schedule',
  FAQ:'FAQ', MEALS:'Meals', LOG:'Log', TEMPLATES:'Templates'
};

/* column indexes, zero based */
var G = { PARTY:0, PREFIX:1, FIRST:2, LAST:3, EMAIL:4, PHONE:5, ATTENDING:6,
          MEAL:7, SCOPE:8, DIET:9, UPDATED:10, GID:11, NOTES:12 };
var P = { PARTY:0, NAME:1, OPEN:2, TOKEN:3, LINK:4, WAVE:5, DEADLINE:6,
          INVITED:7, REPLIED:8, ATTENDING:9, EMAILS:10, NOTE:11, LASTREPLY:12,
          SENT:13, REMINDED:14, THANKED:15, OPENED:16, ADMIN:17 };
var GUEST_COLS = 13, PARTY_COLS = 18;
var GHEAD = ['Party','Prefix','First Name','Last Name','Email','Phone','Attending','Meal',
             'Coming To','Dietary Notes','Updated','Guest ID','Admin Notes'];
var PHEAD = ['Party','Party Name','RSVP Open','Link Code','Invite Link','Wave','RSVP Deadline',
             'Invited','Replied','Attending','Email(s)','Note From Guests','Last Reply',
             'Invite Sent','Reminder Sent','Thank You Sent','Invite Opened','Admin Notes'];

/* How a guest is written out. The prefix (Mr., Mrs., Dr.) is optional and is
   never enough by itself: a row with a prefix and no name is still unnamed. */
function plainName(g){
  return (String(g[G.FIRST]||'').trim()+' '+String(g[G.LAST]||'').trim()).trim();
}
function guestName(g){
  var name = plainName(g);
  return name ? (String(g[G.PREFIX]||'').trim()+' '+name).trim() : '';
}
function joinNames(list){
  return list.length <= 1 ? (list[0] || '')
       : list.slice(0,-1).join(', ') + ' and ' + list[list.length-1];
}
/* A party written out formally, "Mrs. Mary Wong and Mr. David Wong", or blank
   when nobody in it has a prefix, so callers can fall back to what they had. */
function formalNames(guests){
  var any = guests.some(function(g){ return String(g[G.PREFIX]||'').trim() && plainName(g); });
  return any ? joinNames(guests.map(guestName).filter(String)) : '';
}

/* Which parts of the day a guest is coming to. The first is the usual answer,
   so it is what a blank falls back to. */
var SCOPES = ['Wedding Ceremony & Reception',
              'Reception Only (dinner/dancing)',
              'Wedding Ceremony Only'];
function normScope(v){
  var t = String(v == null ? '' : v).trim();
  if(!t) return '';
  for(var i=0;i<SCOPES.length;i++){
    if(SCOPES[i].toLowerCase() === t.toLowerCase()) return SCOPES[i];
  }
  /* tolerant of a hand-typed shorthand in the sheet */
  var l = t.toLowerCase();
  if(l.indexOf('reception only') === 0 || l === 'reception') return SCOPES[1];
  if(l.indexOf('ceremony only')  === 0 || l === 'ceremony')  return SCOPES[2];
  return SCOPES[0];
}

var SESSION_HOURS = 12;

/* ==========================================================================
   ROUTING
   ========================================================================== */

function doGet(e){
  var p = (e && e.parameter) || {};
  try{
    switch(p.action || 'party'){
      case 'ping':   return json({ok:true, pong:true, time:new Date().toISOString()});
      case 'site':   return json({ok:true, site:siteContent()});
      case 'find':   return json(findParties(p.q));
      case 'party':  return json(getParty(p.token));
      case 'seen':
        /* this one writes, so it waits its turn like everything else that does */
        var seenLock = LockService.getScriptLock();
        if(!seenLock.tryLock(8000)) return json({ok:false});
        try{ return json(markOpened(p.token)); } finally { seenLock.releaseLock(); }
      default:       return json({ok:false, error:'Unknown action'});
    }
  }catch(err){ return json({ok:false, error:msg(err)}); }
}

function doPost(e){
  var lock = LockService.getScriptLock();
  try{
    if(!lock.tryLock(25000))
      return json({ok:false, busy:true, error:'We are saving a few other things right now. Please wait a moment and try again.'});
    var b = JSON.parse(e.postData.contents);
    var a = b.action || '';

    /* --- public --- */
    if(a === 'rsvp')  return json(saveRsvp(b));
    if(a === 'login') return json(login(b));

    /* --- everything below needs a valid admin session --- */
    if(a.indexOf('admin.') !== 0) return json({ok:false, error:'Unknown action'});
    if(!validSession(b.token))    return json({ok:false, error:'Your session expired. Please sign in again.', reauth:true});

    if(a !== 'admin.logout' && a !== 'admin.data') assertColumns();
    switch(a){
      case 'admin.data':        ensureSchema(); assertColumns(); adoptSheetEdits(); return json({ok:true, data:adminData(b.light)});
      case 'admin.log':         return json({ok:true, log:readLog()});
      case 'admin.saveGuest':   return json(portalEdit(adminSaveGuest, b));
      case 'admin.deleteGuest': return json(portalEdit(adminDeleteGuest, b));
      case 'admin.saveParty':   return json(portalEdit(adminSaveParty, b));
      case 'admin.savePartyBundle': return json(portalEdit(adminSavePartyBundle, b));
      case 'admin.deleteParty': return json(portalEdit(adminDeleteParty, b));
      case 'admin.saveRows':    return json(adminSaveRows(b));
      case 'admin.saveConfig':  return json(adminSaveConfig(b));
      case 'admin.preview':     return json({ok:true, html:renderEmail(b.subject, b.body, previewParty(b.partyId))});
      case 'admin.send':        adoptSheetEdits(); return json(adminSend(b));
      case 'admin.logout':      return json(logout(b));
      default:                  return json({ok:false, error:'Unknown action'});
    }
  }catch(err){
    return json({ok:false, error:msg(err)});
  }finally{
    try{ lock.releaseLock(); }catch(_){}
  }
}

/* Corrections waiting in the sheet go through first, then the portal's edit,
   whose own choice of address and name stands. */
function portalEdit(save, b){
  carryCorrections();
  try{ return save(b); } finally { rememberGuests(); }
}

function json(o){
  return ContentService.createTextOutput(JSON.stringify(o))
                       .setMimeType(ContentService.MimeType.JSON);
}
function msg(err){ return String((err && err.message) || err); }

/* ==========================================================================
   AUTH
   Password lives in Script Properties, never in this file or the repo.
   Sessions are random tokens with an expiry, also in Script Properties.
   ========================================================================== */

function props(){ return PropertiesService.getScriptProperties(); }

function login(b){
  var want = String(props().getProperty('ADMIN_PASSWORD') || '');
  var user = String(props().getProperty('ADMIN_USER') || 'wedding');
  if(!want) return {ok:false, error:'No admin password is set on the server yet.'};

  /* crude but effective brute-force brake */
  var fails = Number(props().getProperty('LOGIN_FAILS') || 0);
  var until = Number(props().getProperty('LOGIN_BLOCKED_UNTIL') || 0);
  if(until && Date.now() < until){
    return {ok:false, error:'Too many attempts. Try again in a few minutes.'};
  }

  if(String(b.user||'').trim().toLowerCase() !== user.toLowerCase() ||
     String(b.pass||'') !== want){
    fails++;
    props().setProperty('LOGIN_FAILS', String(fails));
    if(fails >= 6){
      props().setProperty('LOGIN_BLOCKED_UNTIL', String(Date.now() + 15*60*1000));
      props().setProperty('LOGIN_FAILS', '0');
    }
    return {ok:false, error:'That username or password is not right.'};
  }

  props().setProperty('LOGIN_FAILS', '0');
  props().deleteProperty('LOGIN_BLOCKED_UNTIL');

  var token = Utilities.getUuid().replace(/-/g,'') + Utilities.getUuid().replace(/-/g,'');
  var sessions = readSessions();
  sessions[token] = { exp: Date.now() + SESSION_HOURS*3600*1000, pw: passwordMark() };
  writeSessions(sessions);
  return {ok:true, token:token, expires:sessions[token].exp};
}

function logout(b){
  var s = readSessions();
  delete s[String(b.token||'')];
  writeSessions(s);
  return {ok:true};
}

function readSessions(){
  try{ return JSON.parse(props().getProperty('SESSIONS') || '{}'); }
  catch(e){ return {}; }
}
function writeSessions(s){
  var now = Date.now(), out = {};
  Object.keys(s).forEach(function(k){ if(s[k] && s[k].exp > now) out[k] = s[k]; });
  props().setProperty('SESSIONS', JSON.stringify(out));
}
function validSession(token){
  if(!token) return false;
  var s = readSessions(), one = s.hasOwnProperty(token) ? s[token] : null;
  return !!(one && one.exp > Date.now() && one.pw === passwordMark());
}
/* A fingerprint of the current password, kept with each sign-in, so changing
   the password signs everybody out straight away. */
function passwordMark(){
  return Utilities.base64Encode(Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, 'ne|' + String(props().getProperty('ADMIN_PASSWORD') || '')));
}

/* ==========================================================================
   HELPERS
   ========================================================================== */

function ss(){ return SpreadsheetApp.getActiveSpreadsheet(); }
function sheet(n){
  var s = ss().getSheetByName(n);
  if(!s) throw new Error('Missing tab "'+n+'". Run setup() once.');
  return s;
}
function rows(name){
  var s = sheet(name), last = s.getLastRow();
  if(last < 2) return [];
  return s.getRange(2,1,last-1,s.getLastColumn()).getValues();
}
function pad(v){
  if(v === '' || v === null || v === undefined) return '';
  var s = String(v).trim();
  if(!/^\d+$/.test(s)) return s;
  var n = s.replace(/^0+(?=\d)/, '');
  return n.length > 4 ? n : ('0000'+n).slice(-4);     /* 10001 is not party 0001 */
}
/* A number a household can actually have: 1 to 9999. */
function isPartyNo(id){ return /^(?!0000)\d{4}$/.test(id); }
/* The heading row, pasted in along with the guests. */
function isHeading(g){ return normName(g[G.FIRST]) === 'first name' || normName(g[G.LAST]) === 'last name'; }
function normAttend(v){
  var s = String(v||'').trim().toLowerCase();
  if(s === 'yes' || s === 'y' || s === 'true'  || s === 'attending') return 'yes';
  if(s === 'no'  || s === 'n' || s === 'false' || s === 'declined')  return 'no';
  return '';
}
function isTrue(v){ return v === true || String(v).trim().toUpperCase() === 'TRUE'; }
function ymd(d){
  if(!d) return '';
  if(d instanceof Date) return Utilities.formatDate(d, ss().getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  return String(d).trim();
}
function prettyDate(v){
  var s = ymd(v);
  if(!s) return '';
  var parts = s.split('-');
  if(parts.length !== 3) return s;
  var d = new Date(Number(parts[0]), Number(parts[1])-1, Number(parts[2]));
  if(isNaN(d)) return s;
  var months = ['January','February','March','April','May','June','July',
                'August','September','October','November','December'];
  return months[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear();
}
function cfg(key, dflt){
  var v = rows(SH.CONFIG);
  for(var i=0;i<v.length;i++){
    if(String(v[i][0]).trim().toLowerCase() === String(key).trim().toLowerCase()){
      return (v[i][1] === '' || v[i][1] === null) ? dflt : v[i][1];
    }
  }
  return dflt;
}
function setCfg(key, value){
  var s = sheet(SH.CONFIG), v = s.getDataRange().getValues();
  for(var i=1;i<v.length;i++){
    if(String(v[i][0]).trim().toLowerCase() === String(key).trim().toLowerCase()){
      s.getRange(i+1, 2).setNumberFormat('@').setValue(value); return;
    }
  }
  s.appendRow([key, value, '']);
}
/* Link codes come from the server's secure random source, not Math.random. */
function newToken(){
  var abc = 'abcdefghjkmnpqrstuvwxyz23456789', out = '';
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
                                      Utilities.getUuid() + Utilities.getUuid());
  for(var i=0;i<8;i++) out += abc.charAt((bytes[i] & 255) % abc.length);
  return out;
}
function today(){ return Utilities.formatDate(new Date(), 'America/Vancouver', 'yyyy-MM-dd'); }
function validEmail(e){ return /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>".]{2,}$/.test(String(e||'')); }

/* Sheets have a fixed number of rows; writing past the last one is an error. */
function needRow(s, row){
  var max = s.getMaxRows();
  if(row > max) s.insertRowsAfter(max, row - max + 50);
}

/* The code finds columns by position. If a column has been inserted, removed
   or dragged, stop rather than file answers under the wrong heading. A heading
   that was only reworded is harmless and is let through. */
function assertColumns(){
  [[SH.GUESTS, GHEAD], [SH.PARTIES, PHEAD]].forEach(function(t){
    var s = sheet(t[0]);
    var hdr = s.getRange(1,1,1,Math.max(s.getLastColumn(), t[1].length)).getValues()[0]
               .map(function(x){ return String(x).trim(); });
    t[1].forEach(function(want, i){
      if(hdr[i] !== want && hdr.indexOf(want) !== -1)
        throw new Error('The columns in the ' + t[0] + ' tab have moved, so nothing was changed. ' +
                        'Please email us at ' + sendAsAddress() + '.');
    });
  });
}

/* Names compared the way a person would: accents, apostrophes, hyphens,
   capitals and spacing make no difference. */
function normName(v){
  return String(v == null ? '' : v).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase()
    .replace(/['\u2018\u2019\u02bc`\u00b4.]/g,'')
    .replace(/[\s,_\-\u2010-\u2015]+/g,' ').trim();
}

/* The same name without a title in front: "mr david wong" -> "david wong".
   A title on its own is left alone. */
function dropTitles(n){
  return n.replace(/^(?:(?:mr|mrs|ms|miss|mx|dr|prof|rev|and|&) )+(?=\S)/, '');
}

/* What to call a household nobody has named: "Mary & David Wong", or
   "Dixie Wong & Shawn Yu" when the surnames differ. */
function householdName(guests){
  var list = guests.filter(plainName);
  if(!list.length) return '';
  var last = String(list[0][G.LAST]||'').trim();
  var same = last && list.every(function(g){
    return String(g[G.LAST]||'').trim() === last && String(g[G.FIRST]||'').trim();
  });
  var names = list.map(function(g){ return same ? String(g[G.FIRST]).trim() : plainName(g); });
  var tail = names.pop();
  return (names.length ? names.join(', ') + ' & ' : '') + tail + (same ? ' ' + last : '');
}
function partyLabel(name, id, guests){
  var n = String(name||'').trim();
  if(n && !/^party \d+$/i.test(n)) return n;
  return householdName(guests) || n || ('Party ' + id);
}

/* ==========================================================================
   IS THIS PARTY'S RSVP OPEN?
   The one place that decides. All three have to agree: the master switch in
   Settings, the party's own lock, and the deadline (the party's own if it has
   one, otherwise the one in Settings). The deadline day itself still counts.
   ========================================================================== */
function rsvpRules(){
  return { master: isTrue(cfg('RSVP Open', true)), deadline: ymd(cfg('RSVP Deadline','')), today: today() };
}
function closedBecause(pv, rules){
  if(!rules.master) return 'RSVPs are switched off in Settings';
  var dl = ymd(pv[P.DEADLINE]) || rules.deadline;
  if(/^\d{4}-\d{2}-\d{2}$/.test(dl) && rules.today > dl) return 'the RSVP deadline has passed';
  if(!isTrue(pv[P.OPEN])) return 'their RSVP is closed';
  return '';
}
function siteUrl(){
  return String(cfg('Site URL','https://natalie-eric.website')).replace(/\/+$/,'');
}
function sendAsAddress(){
  return String(cfg('Send As','natalie.eric.2027@gmail.com')).trim();
}

/* Addresses copied on every guest email, so we keep a copy of everything that
   goes out. Guests see these, which is the point: a wedding email that visibly
   comes from the couple reads as personal rather than as a mail-out. */
function ccAddresses(){
  return String(cfg('CC Addresses',''))
           .split(/[,;]/).map(function(x){ return x.trim(); }).filter(String);
}
function sendAs(){
  var want = sendAsAddress();
  if(!want) return '';
  try{
    var a = GmailApp.getAliases();
    for(var i=0;i<a.length;i++){ if(a[i].toLowerCase() === want.toLowerCase()) return a[i]; }
  }catch(e){}
  return '';
}
function mailOptions(){
  var o = { name:'Natalie & Eric', replyTo: sendAsAddress() };
  var alias = sendAs();
  if(alias) o.from = alias;
  return o;
}
/* The log is written in one go at the end of a request. Writing a row per
   field change was a sheet round trip each time, which is what made saving
   a whole party card take the best part of half a minute. */
var _logBuf = null;
function beginBatch(){ _logBuf = []; }
function endBatch(){
  var buf = _logBuf; _logBuf = null;
  if(!buf || !buf.length) return;
  try{
    var s = sheet(SH.LOG), row = s.getLastRow() + 1;
    needRow(s, row + buf.length);
    s.getRange(row, 2, buf.length, 6).setNumberFormat('@');
    s.getRange(row, 1, buf.length, 7).setValues(buf);
  }catch(e){}
}
function logChange(party, guest, field, from, to, by){
  var line = [new Date(), pad(party), String(guest||''), String(field||''),
              String(from||''), String(to||''), by || 'guest'];
  if(_logBuf){ _logBuf.push(line); return; }
  try{
    var s = sheet(SH.LOG), row = s.getLastRow() + 1;
    needRow(s, row);
    s.getRange(row, 2, 1, 6).setNumberFormat('@');
    s.getRange(row, 1, 1, 7).setValues([line]);
  }catch(e){}
}

/* ==========================================================================
   PUBLIC: site content
   The website renders its schedule, FAQ and meal list from here, so Eric can
   change them in the sheet without touching code.
   ========================================================================== */

function siteContent(){
  var sched = scheduleState();

  var faq = rows(SH.FAQ)
    .filter(function(r){ return String(r[1]).trim() && isTrue(r[3]); })
    .sort(function(a,b){ return Number(a[0]||0) - Number(b[0]||0); })
    .map(function(r){ return { q:String(r[1]).trim(), a:String(r[2]) }; });

  var meals = rows(SH.MEALS)
    .filter(function(r){ return String(r[1]).trim() && isTrue(r[2]); })
    .sort(function(a,b){ return Number(a[0]||0) - Number(b[0]||0); })
    .map(function(r){ return String(r[1]).trim(); });

  return {
    schedule: sched.items,
    /* the schedule's revision and the moment it last changed. The website
       stamps both into every calendar entry it hands out, so a calendar can
       tell an edit from a copy it already holds. */
    rev:      sched.rev,
    updated:  sched.at,
    faq:      faq,
    meals:    meals,
    deadline: ymd(cfg('RSVP Deadline','')),
    date:     weddingDate(),
    dateLong: prettyDateFull(weddingDate()),
    tz:       weddingTz(),
    countdownTo: hhmm(cfg('Countdown To','15:30')) || '15:30',
    venue:    String(cfg('Venue','Riverway Clubhouse')),
    address:  String(cfg('Venue Address','9001 Bill Fox Way, Burnaby, BC V5J 5J3')),
    email:    sendAsAddress()
  };
}

/* ==========================================================================
   THE SCHEDULE, AND THE CALENDARS THAT FOLLOW IT
   One list of events feeds three things: the timeline on the website, the
   calendar entries guests download, and the live feed they can subscribe to.
   They all read from here, so a change made in the portal cannot leave any
   of them behind.
   ========================================================================== */

function weddingDate(){ return ymd(cfg('Wedding Date','2027-07-11')) || '2027-07-11'; }

/* A clock time, however the sheet chose to store it. Typing 15:30 into a cell
   can leave Sheets holding a time value rather than the text, and both have to
   come back as "15:30" or the calendars would be built from nonsense. */
function hhmm(v){
  if(v instanceof Date) return Utilities.formatDate(v, ss().getSpreadsheetTimeZone(), 'HH:mm');
  var t = String(v == null ? '' : v).trim();
  var m = t.match(/^(\d{1,2})(?::(\d{2}))?(?::\d{2})?\s*(?:([ap])\.?m\.?)?$/i);
  if(!m || (!m[2] && !m[3])) return '';                /* "15" alone is too vague */
  var h = Number(m[1]), mins = m[2] || '00', half = (m[3]||'').toLowerCase();
  if(half === 'p' && h < 12) h += 12;
  if(half === 'a' && h === 12) h = 0;
  if(h > 23 || Number(mins) > 59) return '';
  return (h < 10 ? '0' : '') + h + ':' + mins;
}
function weddingTz(){ return String(cfg('Time Zone','-07:00')).trim() || '-07:00'; }

/* "Sunday, July 11, 2027" */
function prettyDateFull(iso){
  var p = String(iso||'').split('-');
  if(p.length !== 3) return String(iso||'');
  var d = new Date(Number(p[0]), Number(p[1])-1, Number(p[2]));
  if(isNaN(d)) return String(iso);
  var days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  return days[d.getDay()] + ', ' + prettyDate(iso);
}

function slugify(s){
  var out = String(s||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
  return out.slice(0,40) || 'event';
}

/* The visible events, in order. Each carries an id derived from its name,
   which is what a calendar uses to recognise an entry it already holds: keep
   the name and an edit updates the entry in place instead of leaving a stale
   second copy behind. */
function scheduleItems(){
  var seen = {};
  return rows(SH.SCHEDULE)
    .filter(function(r){ return String(r[3]).trim() && isTrue(r[7]); })
    .sort(function(a,b){ return Number(a[0]||0) - Number(b[0]||0); })
    .map(function(r){
      var id = slugify(r[3]);
      seen[id] = (seen[id] || 0) + 1;
      if(seen[id] > 1) id += '-' + seen[id];
      return {
        uid:   id,
        start: hhmm(r[1]), end: hhmm(r[2]),
        title: String(r[3]).trim(), place: String(r[4]).trim(),
        note:  String(r[5]).trim(),
        tags:  String(r[6]||'').split(',').map(function(x){ return x.trim(); }).filter(String)
      };
    });
}

/* The schedule, plus a revision number that moves only when something about
   the day actually changes — whoever changed it, and whether they used the
   portal or typed straight into the sheet. Calendars compare it to decide
   whether an entry they are holding needs updating. */
function scheduleState(){
  var items = scheduleItems();
  var print = Utilities.base64Encode(Utilities.computeDigest(
      Utilities.DigestAlgorithm.MD5,
      JSON.stringify(items) + '|' + weddingDate() + '|' + weddingTz() + '|' +
      cfg('Venue','') + '|' + cfg('Venue Address','')));

  var pr = props();
  var was = pr.getProperty('SCHEDULE_PRINT');
  var rev = Number(pr.getProperty('SCHEDULE_REV') || 0) || 0;
  var at  = pr.getProperty('SCHEDULE_AT') || '';

  if(was !== print || !at){
    if(was) rev += 1;                       /* first run only records, no bump */
    at = Utilities.formatDate(new Date(), 'UTC', "yyyyMMdd'T'HHmmss'Z'");
    pr.setProperties({SCHEDULE_PRINT:print, SCHEDULE_REV:String(rev), SCHEDULE_AT:at});
  }
  return { items:items, rev:rev, at:at };
}

/* ==========================================================================
   PUBLIC: find a party by name
   Returns every open party with a matching guest, each with the full list
   of names in it, so a guest can pick the right household. Parties that are
   not open are invisible, which is also what keeps invite waves private:
   a guest who has not been invited yet simply is not found, and learns
   nothing about who was invited first.
   ========================================================================== */

function findParties(q){
  /* Partial names work on purpose, from two letters: the start of a first or
     last name, or any part of the full name. A title in front, or the last
     name written first, makes no difference. */
  assertColumns();
  var asked = normName(q), bare = dropTitles(asked);
  var needles = (bare === asked ? [asked] : [asked, bare]).filter(function(n){ return n.length >= 2; });
  if(!needles.length) return {ok:true, matches:[]};

  var guests  = rows(SH.GUESTS);
  var parties = rows(SH.PARTIES);

  var members = {}, inParty = {};
  guests.forEach(function(g){
    var id = pad(g[G.PARTY]);
    if(!id) return;
    var name = guestName(g);
    if(!name) return;
    (members[id] = members[id] || []).push(name);
    (inParty[id] = inParty[id] || []).push(g);
  });

  var hit = {};
  guests.forEach(function(g){
    var last  = normName(g[G.LAST]);
    var first = normName(g[G.FIRST]);
    var full  = (first + ' ' + last).trim();
    var back  = (last + ' ' + first).trim();
    if(!full) return;
    var id = pad(g[G.PARTY]);
    var squash = function(x){ return x.replace(/ /g,''); };
    needles.forEach(function(needle){
      var tight = squash(needle);
      /* "berg" finds "van der Berg" and "garcia" finds "García-López" */
      var part = needle.length > 2 && (' '+last+' ').indexOf(' '+needle+' ') !== -1;
      if(part || tight === squash(last) || tight === squash(first) ||
         tight === squash(full) || tight === squash(back)){
        hit[id] = 2;
      } else if(last.indexOf(needle) === 0 || first.indexOf(needle) === 0 ||
                full.indexOf(needle) !== -1 || back.indexOf(needle) === 0 ||
                squash(last).indexOf(tight) === 0){
        hit[id] = hit[id] || 1;
      }
    });
  });

  /* whole-name matches first, so the limit below never hides one behind partials */
  var exact = [], partial = [], rules = rsvpRules();
  /* "closed" is said to everyone once RSVPs are over, whatever name they type,
     or to a household that was invited. Someone not invited yet is simply not
     found, as before. */
  var over = !rules.master || (/^\d{4}-\d{2}-\d{2}$/.test(rules.deadline) && rules.today > rules.deadline);
  parties.forEach(function(r){
    var id = pad(r[P.PARTY]);
    if(!hit[id] || !r[P.TOKEN]) return;
    if(closedBecause(r, rules)){ if(r[P.SENT]) over = true; return; }
    (hit[id] === 2 ? exact : partial).push({
      code:    String(r[P.TOKEN]),
      label:   partyLabel(r[P.NAME], id, inParty[id] || []),
      invitee: formalNames(inParty[id] || []),
      members: members[id] || []
    });
  });
  var all = exact.concat(partial);
  return {ok:true, matches: all.slice(0, 12), more: all.length > 12, closed: over && !all.length};
}

/* ==========================================================================
   PUBLIC: load one party
   ========================================================================== */

function partyRowByToken(token){
  if(!token) return 0;
  var v = rows(SH.PARTIES);
  for(var i=0;i<v.length;i++){
    if(String(v[i][P.TOKEN]).trim() === String(token).trim()) return i+2;
  }
  return 0;
}

function buildParty(row){
  var pv = sheet(SH.PARTIES).getRange(row,1,1,PARTY_COLS).getValues()[0];
  var id = pad(pv[P.PARTY]);
  var guests = rows(SH.GUESTS);
  var list = [], mine = guests.filter(function(g){ return pad(g[G.PARTY]) === id; });
  guests.forEach(function(g, i){
    if(pad(g[G.PARTY]) !== id) return;
    var name = guestName(g);
    if(!name) return;
    list.push({
      id:        String(g[G.GID] || ('r'+(i+2))),
      row:       i+2,
      name:      name,
      attending: normAttend(g[G.ATTENDING]),
      meal:      String(g[G.MEAL] || ''),
      scope:     normScope(g[G.SCOPE]),
      diet:      String(g[G.DIET] || '')
    });
  });
  return {
    code:      String(pv[P.TOKEN] || ''),
    partyId:   id,
    label:     partyLabel(pv[P.NAME], id, mine),
    invitee:   formalNames(mine),
    open:      !closedBecause(pv, rsvpRules()),
    deadline:  ymd(pv[P.DEADLINE]),
    responded: list.some(function(g){ return g.attending === 'yes' || g.attending === 'no'; }),
    note:      String(pv[P.NOTE] || ''),
    /* the address itself stays private; the page only needs to know we have one */
    hasEmail:  !!String(pv[P.EMAILS] || '').trim(),
    guests:    list
  };
}

function getParty(token){
  if(!token) return {ok:false, error:'No invitation code was supplied.'};
  assertColumns();
  var row = partyRowByToken(token);
  if(!row) return {ok:false, error:"We couldn't find that invitation link."};
  return {ok:true, site:siteContent(), party:buildParty(row)};
}

/* ==========================================================================
   PUBLIC: save an RSVP
   Enforces the per-party lock on the server, logs every change, and emails
   a notification.
   ========================================================================== */

/* Stamped the first time a party actually opens its invitation link and the
   page loads with their token. This is a real first-party page view, not a
   pixel in the email: nothing is added to the message, nothing is fetched by
   a mail client on the guest's behalf, and a mail app pre-loading images
   cannot fake it. Written once and then left alone, so the common case is a
   read and no write at all. */
function markOpened(token){
  if(!token) return {ok:false};
  assertColumns();
  var row = partyRowByToken(token);
  if(!row) return {ok:false};
  var s = sheet(SH.PARTIES);
  var cell = s.getRange(row, P.OPENED+1);
  if(String(cell.getValue()||'').trim()) return {ok:true, already:true};
  cell.setValue(new Date());
  logChange(pad(s.getRange(row, P.PARTY+1).getValue()), '', 'Invitation opened', '', 'first view', 'guest');
  return {ok:true, first:true};
}

function saveRsvp(body){
  ensureSchema();
  assertColumns();
  var row = partyRowByToken(body.token);
  if(!row) return {ok:false, error:"We couldn't find that invitation link."};

  var before = buildParty(row);
  if(!before.open){
    return {ok:false, locked:true,
            error:'RSVPs for your party are closed. Please email us and we will help.'};
  }

  var byId = {}, meals = mealList(), work = [], subs = body.guests || [];
  before.guests.forEach(function(g){ byId['#'+g.id] = g; });

  /* check everything first, so a reply is saved whole or not at all */
  for(var i=0;i<subs.length;i++){
    var sub = subs[i], t = byId['#'+sub.id];
    if(!t) return {ok:false, stale:true,
                   error:'Your invitation has been updated since you opened this page. Please refresh and send your reply again.'};
    var attending = sub.attending === 'yes' ? 'Yes' : sub.attending === 'no' ? 'No' : '';
    var meal  = attending === 'Yes' ? String(sub.meal||'').trim() : '';
    if(meal && meal !== t.meal && meals.indexOf(meal) === -1)
      return {ok:false, stale:true, error:'The menu has changed since you opened this page. Please refresh and choose a meal again.'};
    work.push({ t:t, attending:attending, meal:meal,
                scope: attending === 'Yes' ? normScope(sub.scope) : '',
                diet:  attending === 'Yes' ? String(sub.diet||'').trim().slice(0,500) : '' });
  }

  var gs = sheet(SH.GUESTS), stamp = new Date(), changes = [];
  work.forEach(function(w){
    var t = w.t, had = changes.length;
    if(normAttend(w.attending) !== t.attending)
      changes.push([t.name,'Attending', t.attending || '(no reply)', normAttend(w.attending) || '(cleared)']);
    if(w.meal !== t.meal)   changes.push([t.name,'Meal', t.meal || '(none)', w.meal || '(none)']);
    if(w.scope !== t.scope) changes.push([t.name,'Coming to', t.scope || '(none)', w.scope || '(none)']);
    if(w.diet !== t.diet)   changes.push([t.name,'Dietary notes', t.diet || '(none)', w.diet || '(none)']);
    if(changes.length === had) return;                /* nothing new for this guest */

    gs.getRange(t.row, G.ATTENDING+1, 1, 4).setNumberFormat('@')
      .setValues([[w.attending, w.meal, w.scope, w.diet]]);
    gs.getRange(t.row, G.UPDATED+1).setValue(stamp);
  });

  var ps = sheet(SH.PARTIES), told = {};
  if(body.note !== undefined && body.note !== null){
    var note = String(body.note).trim().slice(0,1000);
    if(note !== before.note.trim()){
      ps.getRange(row, P.NOTE+1).setNumberFormat('@').setValue(note);
      logChange(before.partyId, '', 'Note from guests', before.note, note, 'guest');
      told.note = note || '(they cleared their note)';
    }
  }

  /* An address typed on the form is used only when we have none for the party.
     Otherwise it is passed on to Natalie and Eric to add, so nobody can put
     themselves on another household's emails. */
  var typed = String(body.email||'').split(/[,;]/)[0].trim();
  if(typed){
    if(!validEmail(typed)) typed = '';
    var cell = ps.getRange(row, P.EMAILS+1), have = String(cell.getValue()||'').trim();
    if(typed && have.toLowerCase().split(/[,;]\s*/).indexOf(typed.toLowerCase()) === -1){
      if(!have){
        cell.setNumberFormat('@').setValue(typed);
        logChange(before.partyId, '', 'Email added', '(none)', typed, 'guest');
        told.email = typed + ' (saved to their party)';
      } else {
        logChange(before.partyId, '', 'Email offered, not added', have, typed, 'guest');
        told.email = typed + ' (NOT added: we already have ' + have + '. Add it in the portal if it is right.)';
      }
    }
  }

  var news = changes.length || told.note || told.email;
  if(news) ps.getRange(row, P.LASTREPLY+1).setValue(stamp);
  SpreadsheetApp.flush();

  var isUpdate = before.responded;
  changes.forEach(function(c){
    logChange(before.partyId, c[0], c[1], c[2], c[3], isUpdate ? 'guest (changed)' : 'guest');
  });

  var after = buildParty(row);
  if(news && mayNotify(before.partyId)){
    try{ notifyRsvp(after, told, isUpdate, changes); }catch(e){}
  }
  return {ok:true, party:after};
}

/* Notifications come out of the same daily allowance as invitations, so one
   party can trigger at most ten an hour. The reply itself is always saved. */
function mayNotify(partyId){
  try{
    var c = CacheService.getScriptCache(), k = 'notify_' + partyId, n = Number(c.get(k) || 0);
    if(n >= 10) return false;
    c.put(k, String(n + 1), 3600);
  }catch(e){}
  return true;
}

function notifyRsvp(party, body, isUpdate, changes){
  if(String(cfg('Notify On RSVP','TRUE')).toUpperCase() !== 'TRUE') return;
  var to = String(cfg('Notify Email','') || sendAsAddress());
  if(!to) return;

  var yes = party.guests.filter(function(g){ return g.attending === 'yes'; });
  var lines = party.guests.map(function(g){
    return '  ' + g.name + ': ' +
      (g.attending === 'yes'
        ? 'Attending (' + (g.meal || 'no meal chosen') + ')' + (g.diet ? ' [' + g.diet + ']' : '')
        : g.attending === 'no' ? 'Not attending' : 'No reply');
  }).join('\n');

  var changeText = '';
  if(isUpdate && changes.length){
    changeText = '\n\nThey CHANGED an earlier reply:\n' + changes.map(function(c){
      return '  ' + c[0] + ' - ' + c[1] + ': ' + c[2] + '  ->  ' + c[3];
    }).join('\n');
  }

  GmailApp.sendEmail(to,
    (isUpdate ? 'RSVP updated: ' : 'RSVP: ') + party.label + ' (' + yes.length + ' attending)',
    party.label + (isUpdate ? ' changed their reply.' : ' just replied.') + '\n\n' + lines +
      changeText +
      (body.note  ? '\n\nTheir note:\n' + body.note : '') +
      (body.email ? '\n\nContact: ' + body.email : '') +
      '\n\nParty ' + party.partyId + '\n' + ss().getUrl(),
    notifyOptions(to));
}

/* This one goes to Natalie and Eric, not to a guest, so it does not wear the
   alias. Sending from the alias TO the alias is a message to yourself: Gmail
   keeps a single copy but files it under BOTH Sent and Inbox, which reads as
   two emails. Leaving the alias off, and only using it when the notification
   is going somewhere else, keeps it to one. */
function notifyOptions(to){
  var o = { name:'Wedding RSVPs', replyTo: sendAsAddress() };
  var alias = sendAs();
  if(alias && String(to).toLowerCase().indexOf(String(alias).toLowerCase()) === -1) o.from = alias;
  return o;
}

/* ==========================================================================
   ADMIN: read everything the portal needs in one call
   ========================================================================== */

/* ==========================================================================
   ADOPT WHATEVER WAS TYPED STRAIGHT INTO THE SHEET

   Natalie and Eric can add rows to the Guests tab by hand, which is much
   faster than the portal for a long list. This runs before every admin read
   and quietly finishes the job: gives each guest an id, creates any party a
   guest refers to, and gives every party a name, a link code and an invite
   link. New parties come in CLOSED, exactly like ones made in the portal, so
   a hand-typed row can never leak into an earlier invite wave.

   A guest with no usable party number is left alone and reported, never
   guessed at: a wrong guess would split a family or join two strangers.

   It only writes when something is actually missing, so the normal case
   costs one read and nothing else.
   ========================================================================== */
function adoptSheetEdits(){
  var wrote = false;

  /* --- guests: fill in ids, remember which parties are referenced --- */
  var gs = sheet(SH.GUESTS), gv = rows(SH.GUESTS), referenced = {}, gids = {}, home = {};
  var known = {}, setParty = {}, setGid = {};
  rows(SH.PARTIES).forEach(function(r){ var k = pad(r[P.PARTY]); if(k) known[k] = true; });
  for(var i=0;i<gv.length;i++){
    var r = gv[i], row = i+2;
    var name = (String(r[G.FIRST]||'').trim()+' '+String(r[G.LAST]||'').trim()).trim();
    if(!name) continue;

    var party = pad(r[G.PARTY]);
    if(!isPartyNo(party) || isHeading(r)) continue;                       /* see unplacedGuests */
    if(String(r[G.PARTY]) !== party) setParty[row] = party;               /* 1 -> 0001 */
    referenced[party] = true;
    (home[party] = home[party] || []).push(r);

    /* a row copied and pasted brings its id along; two guests must not share one */
    var gid = String(r[G.GID]||'').trim(), dupe = gid && gids['#'+gid];
    gids['#'+gid] = true;
    if(!gid || dupe) setGid[row] = 'g-' + party + '-' + Utilities.getUuid().slice(0,6);
  }
  if(writeCells(gs, G.PARTY+1, setParty)) wrote = true;
  if(writeCells(gs, G.GID+1, setGid)) wrote = true;

  /* a guest can name a party that has no row yet; make it first, so it is
     finished off below along with the rest */
  var fresh = [];
  for(var key in referenced){ if(!known[key]) fresh.push(key); }
  if(fresh.length){ addParties(fresh, home); wrote = true; }

  /* --- parties: carry over corrections, then finish the incomplete ones --- */
  if(carryCorrections(home)) wrote = true;
  var ps = sheet(SH.PARTIES), pv = rows(SH.PARTIES), used = {};
  for(var j=0;j<pv.length;j++){
    var pr = pv[j], prow = j+2;
    var pid = pad(pr[P.PARTY]);
    if(!pid) continue;
    if(String(pr[P.PARTY]) !== pid){
      ps.getRange(prow, P.PARTY+1).setNumberFormat('@').setValue(pid);
      wrote = true;
    }
    if(pr[P.TOKEN]) used[String(pr[P.TOKEN])] = true;

    var label = partyLabel(pr[P.NAME], pid, home[pid] || []);
    if(String(pr[P.NAME]||'').trim() !== label){
      ps.getRange(prow, P.NAME+1).setNumberFormat('@').setValue(label);
      wrote = true;
    }
    if(!String(pr[P.EMAILS]||'').trim()){
      var mails = guestEmails(home[pid]);
      if(mails){
        ps.getRange(prow, P.EMAILS+1).setNumberFormat('@').setValue(mails);
        wrote = true;
      }
    }
    if(!String(pr[P.TOKEN]||'').trim()){
      var t; do { t = newToken(); } while(used[t]);
      used[t] = true;
      ps.getRange(prow, P.TOKEN+1).setNumberFormat('@').setValue(t);
      ps.getRange(prow, P.LINK+1).setNumberFormat('@').setValue(siteUrl() + '/?i=' + t);
      wrote = true;
    } else if(!String(pr[P.LINK]||'').trim()){
      ps.getRange(prow, P.LINK+1).setNumberFormat('@')
        .setValue(siteUrl() + '/?i=' + String(pr[P.TOKEN]).trim());
      wrote = true;
    }
    if(pr[P.OPEN] !== true && pr[P.OPEN] !== false){
      ps.getRange(prow, P.OPEN+1).insertCheckboxes();
      ps.getRange(prow, P.OPEN+1).setValue(false);        /* closed until invited */
      wrote = true;
    }
    if(pr[P.WAVE] === '' || pr[P.WAVE] === null){
      ps.getRange(prow, P.WAVE+1).setValue(1);
      wrote = true;
    }
  }

  if(wrote){ SpreadsheetApp.flush(); refreshPartyMetrics(); }
  return wrote;
}

/* Writes a column's changed cells, {row: text}, a run of neighbours at a time.
   A long pasted list would otherwise be a round trip per guest. Cells that are
   not changing are never touched. */
function writeCells(s, col, cells){
  var at = Object.keys(cells).map(Number).sort(function(a,b){ return a - b; });
  for(var i=0;i<at.length;){
    var j = i;
    while(j + 1 < at.length && at[j+1] === at[j] + 1) j++;
    s.getRange(at[i], col, j-i+1, 1).setNumberFormat('@')
     .setValues(at.slice(i, j+1).map(function(r){ return [cells[r]]; }));
    i = j + 1;
  }
  return at.length > 0;
}

/* New households for a pasted list, finished and written in one go: named,
   closed, each with its own link. Goes below everything already there. */
function addParties(ids, home){
  var s = sheet(SH.PARTIES), v = rows(SH.PARTIES), used = {}, last = 1;
  v.forEach(function(r, i){
    if(r[P.TOKEN]) used[String(r[P.TOKEN])] = true;
    if(r.some(function(x){ return x !== '' && x !== null && x !== false; })) last = i + 2;
  });
  var main = [], mails = [];
  ids.forEach(function(id){
    var t; do { t = newToken(); } while(used[t]);
    used[t] = true;
    main.push([id, partyLabel('', id, home[id] || []), false, t, siteUrl() + '/?i=' + t, 1]);
    mails.push([guestEmails(home[id])]);
  });
  var row = last + 1, n = ids.length;
  needRow(s, row + n - 1);
  s.getRange(row, P.PARTY+1, n, 2).setNumberFormat('@');
  s.getRange(row, P.TOKEN+1, n, 2).setNumberFormat('@');
  s.getRange(row, P.OPEN+1, n, 1).insertCheckboxes();
  s.getRange(row, 1, n, 6).setValues(main);               /* closed until invited */
  s.getRange(row, P.EMAILS+1, n, 1).setNumberFormat('@').setValues(mails);
}
/* Every address in a cell, however they are separated. */
function emailsIn(v){
  return String(v||'').split(/[,;\s\/<>]+/).filter(function(e, i, a){ return validEmail(e) && a.indexOf(e) === i; });
}
function guestEmails(list){
  var all = [];
  (list || []).forEach(function(g){ all = all.concat(emailsIn(g[G.EMAIL])); });
  return all.filter(function(e, i, a){ return a.indexOf(e) === i; }).join(', ');
}

/* ==========================================================================
   CORRECTIONS TYPED INTO THE GUESTS TAB
   Invitations go to the addresses on the party, which start as a copy of its
   guests'. So that a correction in the Guests tab reaches the party, the
   script remembers (as short fingerprints, not addresses) what each party's
   guests had last time, and passes on only what has changed since. An address
   or a name somebody chose for the party themselves is left alone.
   ========================================================================== */
function fingerprint(v){
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,
    String(v||'').trim().toLowerCase(), Utilities.Charset.UTF_8)).slice(0,8);
}
function readSeen(){
  try{
    var out = '', n = Number(props().getProperty('SEEN_N') || 0);
    for(var i=0;i<n;i++) out += props().getProperty('SEEN_' + i) || '';
    return JSON.parse(out || '{}') || {};
  }catch(e){ return {}; }
}
function writeSeen(seen){
  var text = JSON.stringify(seen), had = Number(props().getProperty('SEEN_N') || 0), n = 0;
  for(;n*8000 < text.length;n++) props().setProperty('SEEN_' + n, text.slice(n*8000, (n+1)*8000));
  props().setProperty('SEEN_N', String(n));
  for(var i=n;i<had;i++) props().deleteProperty('SEEN_' + i);
}
function guestsByParty(){
  var home = {};
  rows(SH.GUESTS).forEach(function(g){
    var id = pad(g[G.PARTY]);
    if(plainName(g) && isPartyNo(id) && !isHeading(g)) (home[id] = home[id] || []).push(g);
  });
  return home;
}
function seenNow(home){
  var out = {};
  for(var id in home) out[id] = { e: emailsIn(guestEmails(home[id])).map(fingerprint), n: fingerprint(householdName(home[id])) };
  return out;
}
/* After an edit in the portal, which sets the party's own address and name
   itself, so there is nothing left to pass on. */
function rememberGuests(){ writeSeen(seenNow(guestsByParty())); }

function carryCorrections(home){
  home = home || guestsByParty();
  var was = readSeen(), now = seenNow(home), ps = sheet(SH.PARTIES), wrote = false;
  rows(SH.PARTIES).forEach(function(r, i){
    var id = pad(r[P.PARTY]), old = was[id], mine = home[id] || [];
    if(!id || !old) return;

    var fresh = emailsIn(guestEmails(mine)), marks = fresh.map(fingerprint);
    var have = String(r[P.EMAILS]||'').split(/[,;]/).map(function(x){ return x.trim(); }).filter(String);
    var next = have.filter(function(e){
      var f = fingerprint(e);
      return old.e.indexOf(f) === -1 || marks.indexOf(f) !== -1;
    });
    fresh.forEach(function(e, k){
      if(old.e.indexOf(marks[k]) === -1 && !next.some(function(x){ return x.toLowerCase() === e.toLowerCase(); })) next.push(e);
    });
    if(next.join(', ') !== have.join(', ')){
      ps.getRange(i+2, P.EMAILS+1).setNumberFormat('@').setValue(next.join(', '));
      logChange(id, '', 'Email', have.join(', ') || '(none)', next.join(', ') || '(none)', 'sheet');
      wrote = true;
    }

    /* the name too, if it was ours and this looks like the same people */
    var name = String(r[P.NAME]||'').trim(), better = householdName(mine);
    if(better && better !== name && fingerprint(name) === old.n){
      if(samePeople(name, mine)){
        ps.getRange(i+2, P.NAME+1).setNumberFormat('@').setValue(better);
        logChange(id, '', 'Party name', name, better, 'sheet');
        wrote = true;
      } else now[id].n = old.n;
    }
  });
  if(JSON.stringify(was) !== JSON.stringify(now)) writeSeen(now);
  return wrote;
}

/* Is somebody in the old name still here, give or take a spelling slip? */
function samePeople(name, guests){
  var words = normName(name).split(' ');
  return guests.some(function(g){
    return normName(g[G.FIRST]).split(' ').some(function(f){
      return f && words.some(function(w){ return f === w || (f.length > 2 && typos(f, w) <= (f.length > 5 ? 2 : 1)); });
    });
  });
}
function typos(a, b){
  var row = [];
  for(var j=0;j<=b.length;j++) row[j] = j;
  for(var i=1;i<=a.length;i++){
    var diag = row[0]; row[0] = i;
    for(j=1;j<=b.length;j++){
      var up = row[j];
      row[j] = Math.min(up + 1, row[j-1] + 1, diag + (a.charAt(i-1) === b.charAt(j-1) ? 0 : 1));
      diag = up;
    }
  }
  return row[b.length];
}

/* Named rows the site cannot use yet, for the portal to point out. */
function unplacedGuests(){
  var out = [];
  rows(SH.GUESTS).forEach(function(g, i){
    if(!plainName(g)) return;
    if(isHeading(g)) out.push({ row:i+2, name:plainName(g), why:'heading' });
    else if(!isPartyNo(pad(g[G.PARTY]))) out.push({ row:i+2, name:plainName(g), why:pad(g[G.PARTY]) ? 'number' : 'blank' });
  });
  return out;
}
/* Guests with something in the Email column that is not an address. */
function unreadableEmails(){
  return rows(SH.GUESTS).filter(function(g){
    return plainName(g) && !isHeading(g) && String(g[G.EMAIL]||'').split(/[,;\s\/<>]+/).some(function(e){
      return e.indexOf('@') !== -1 && !validEmail(e); }) ||
      plainName(g) && !isHeading(g) && String(g[G.EMAIL]||'').trim() && !emailsIn(g[G.EMAIL]).length;
  }).map(function(g){ return { party:pad(g[G.PARTY]), name:plainName(g), email:String(g[G.EMAIL]).trim() }; });
}

/* ==========================================================================
   STARTING THE GUEST LIST AFRESH  (Wedding menu, in the sheet itself)
   Pasting a new list over an old one leaves the old replies, addresses and
   "already invited" marks attached to the wrong people. This copies both tabs
   first, checks the copies, and only then empties them. Nothing else changes.
   ========================================================================== */
function startFreshList(){
  var ui = SpreadsheetApp.getUi();
  assertColumns();
  var gs = rows(SH.GUESTS).filter(plainName), ps = rows(SH.PARTIES).filter(function(r){ return pad(r[P.PARTY]); });
  var replies = gs.filter(function(g){ return normAttend(g[G.ATTENDING]); }).length;
  var sent = ps.filter(function(r){ return r[P.SENT]; }).length;
  var count = function(n, one, many){ return n + ' ' + (n === 1 ? one : many); };

  var ask = ui.prompt('Start a fresh guest list',
    'This empties the Guests and Parties tabs so you can paste in a new list. A backup copy of both tabs is made first.\n\n' +
    'Right now there are ' + count(gs.length, 'guest', 'guests') + ' in ' + count(ps.length, 'party', 'parties') +
    ', with ' + count(replies, 'reply', 'replies') + ' and ' + count(sent, 'invitation sent', 'invitations sent') + '.\n\n' +
    (sent ? 'CAREFUL: links in invitations already sent will stop working.\n\n' : '') +
    'Type CLEAR to go ahead.', ui.ButtonSet.OK_CANCEL);
  if(ask.getSelectedButton() !== ui.Button.OK || String(ask.getResponseText()||'').trim().toUpperCase() !== 'CLEAR'){
    ui.alert('Nothing was changed.');
    return;
  }

  var lock = LockService.getScriptLock(), names;
  if(!lock.tryLock(25000)){
    ui.alert('Someone is saving a reply right now, so nothing was changed. Please try again in a minute.');
    return;
  }
  try{
    names = backUpAndClear();
  } finally {
    lock.releaseLock();
  }
  ui.alert('Ready for your list',
    'The old list is saved in the tabs "' + names.join('" and "') + '".\n\n' +
    'Now paste your guests into the Guests tab from row 2: party number, prefix, first name, last name, email, phone. ' +
    'Everyone in a household shares a party number. Use Paste special > Values only.\n\n' +
    'Then open the admin portal and press Reload from sheet.', ui.ButtonSet.OK);
}

function backUpAndClear(){
  var stamp = Utilities.formatDate(new Date(), 'America/Vancouver', 'yyyy-MM-dd HH.mm.ss');
  var tabs = [[SH.GUESTS, GUEST_COLS], [SH.PARTIES, PARTY_COLS]], names = [];

  tabs.forEach(function(t){
    var s = sheet(t[0]), n = s.getLastRow() - 1, name = t[0] + ' backup ' + stamp;
    var copy = s.copyTo(ss()).setName(name);
    /* the counts are live formulas; keep the numbers they show today */
    if(n > 0 && t[0] === SH.PARTIES)
      copy.getRange(2, P.INVITED+1, n, 3).setValues(s.getRange(2, P.INVITED+1, n, 3).getValues());
    names.push(name);
  });
  SpreadsheetApp.flush();
  tabs.forEach(function(t, i){
    var read = function(tab){
      var n = sheet(t[0]).getLastRow() - 1;
      return n > 0 ? JSON.stringify(sheet(tab).getRange(2, 1, n, t[1]).getValues()) : '';
    };
    if(read(t[0]) !== read(names[i])) throw new Error('The backup did not match, so nothing was cleared.');
  });

  var g = sheet(SH.GUESTS), p = sheet(SH.PARTIES);
  p.getRange(2, P.OPEN+1, p.getMaxRows()-1, 1).removeCheckboxes();
  p.getRange(2, 1, p.getMaxRows()-1, PARTY_COLS).clearContent();
  g.getRange(2, 1, g.getMaxRows()-1, GUEST_COLS).clearContent();
  /* text, so "0012" keeps its zeros and "+1 604" is not taken for a sum */
  g.getRange(2, 1, g.getMaxRows()-1, G.PHONE+1).setNumberFormat('@');
  writeSeen({});
  logChange('', '', 'Guest list', 'cleared', 'backup: ' + names[0], 'admin');
  SpreadsheetApp.flush();
  return names;
}

/* Households whose saved name does not fit the people now in them, which is
   what pasting over an old list looks like. Only ever a warning: a name
   somebody chose on purpose may look the same. */
function mixedParties(guests, parties){
  var skip = /^(the|and|&|family|families|household|party|guest|guests|plus|one|of|mr|mrs|ms|miss|mx|dr|prof|rev)$/;
  var words = function(x){ return normName(x).split(' ').filter(function(w){ return w && !skip.test(w); }); };
  return parties.filter(function(p){
    if(!p.name || /^party \d+$/i.test(p.name)) return false;
    var mine = guests.filter(function(g){ return g.party === p.party && (g.first || g.last); });
    if(!mine.length) return false;
    var firsts = {}, lasts = {};
    mine.forEach(function(g){
      words(g.first).forEach(function(w){ firsts['#'+w] = true; });
      words(g.last).forEach(function(w){ lasts['#'+w] = lasts['#'+w+'s'] = lasts['#'+w+'es'] = true; });
    });
    var named = words(p.name);
    return !named.some(function(w){ return firsts['#'+w]; }) &&
            named.some(function(w){ return !lasts['#'+w]; });
  }).map(function(p){ return p.party; });
}

function readLog(){
  return rows(SH.LOG).slice(-400).reverse().map(function(r){
    return { when: r[0] ? new Date(r[0]).toISOString() : '', party:pad(r[1]),
             guest:String(r[2]||''), field:String(r[3]||''),
             from:String(r[4]||''), to:String(r[5]||''), by:String(r[6]||'') };
  });
}

/* adminData(light) — light skips the change log, which is by far the biggest
   part of the payload and is only ever looked at on its own tab. */
function adminData(light){
  ensureSchema();
  var guests = rows(SH.GUESTS).map(function(r, i){
    return { row:i+2, party:pad(r[G.PARTY]), prefix:String(r[G.PREFIX]||''), first:String(r[G.FIRST]||''),
             last:String(r[G.LAST]||''), email:String(r[G.EMAIL]||''),
             phone:String(r[G.PHONE]||''), attending:normAttend(r[G.ATTENDING]),
             meal:String(r[G.MEAL]||''), scope:normScope(r[G.SCOPE]), diet:String(r[G.DIET]||''),
             updated: r[G.UPDATED] ? new Date(r[G.UPDATED]).toISOString() : '',
             id:String(r[G.GID]||''), notes:String(r[G.NOTES]||'') };
  }).filter(function(g){ return isPartyNo(g.party) && (g.first || g.last || g.email || g.phone || g.id) &&
                                normName(g.first) !== 'first name'; });

  var parties = rows(SH.PARTIES).map(function(r, i){
    return { row:i+2, party:pad(r[P.PARTY]), name:String(r[P.NAME]||''),
             open:isTrue(r[P.OPEN]), token:String(r[P.TOKEN]||''),
             link:String(r[P.LINK]||''), wave:String(r[P.WAVE]||''),
             deadline:ymd(r[P.DEADLINE]), emails:String(r[P.EMAILS]||''),
             note:String(r[P.NOTE]||''),
             lastReply: r[P.LASTREPLY] ? new Date(r[P.LASTREPLY]).toISOString() : '',
             sent:      r[P.SENT]      ? new Date(r[P.SENT]).toISOString()      : '',
             reminded:  r[P.REMINDED]  ? new Date(r[P.REMINDED]).toISOString()  : '',
             thanked:   r[P.THANKED]   ? new Date(r[P.THANKED]).toISOString()   : '',
             opened:    r[P.OPENED]    ? new Date(r[P.OPENED]).toISOString()    : '',
             admin:String(r[P.ADMIN]||'') };
  }).filter(function(p){ return p.party; });

  var log = light ? null : readLog();

  return {
    api:      2,        /* the portal checks this before it lets anyone edit */
    guests:   guests,
    parties:  parties,
    mixed:    mixedParties(guests, parties),
    unplaced: unplacedGuests(),
    badEmails: unreadableEmails(),
    log:      log,      /* null when light; the Change log tab asks for it */
    schedule: rows(SH.SCHEDULE).map(function(r,i){
                return { row:i+2, order:r[0], start:hhmm(r[1]), end:hhmm(r[2]),
                         title:String(r[3]||''), place:String(r[4]||''),
                         note:String(r[5]||''), tags:String(r[6]||''), visible:isTrue(r[7]) };
              }).filter(function(x){ return x.title; }),
    faq:      rows(SH.FAQ).map(function(r,i){
                return { row:i+2, order:r[0], q:String(r[1]||''), a:String(r[2]||''), visible:isTrue(r[3]) };
              }).filter(function(x){ return x.q; }),
    meals:    rows(SH.MEALS).map(function(r,i){
                return { row:i+2, order:r[0], meal:String(r[1]||''), visible:isTrue(r[2]) };
              }).filter(function(x){ return x.meal; }),
    config:   rows(SH.CONFIG).map(function(r){
                return { key:String(r[0]||''), value: r[1] instanceof Date ? (r[1].getFullYear() < 1950 ? hhmm(r[1]) : ymd(r[1])) : String(r[1]===null?'':r[1]),
                         help:String(r[2]||'') };
              }).filter(function(x){ return x.key; }),
    templates: rows(SH.TEMPLATES).map(function(r){
                return { key:String(r[0]||''), subject:String(r[1]||''), body:String(r[2]||'') };
               }).filter(function(x){ return x.key; }),
    sheetUrl: ss().getUrl(),
    siteUrl:  siteUrl(),
    /* A consumer Gmail account may send to 100 addresses a day through Apps
       Script. Worth seeing before a wave goes out, and worth pacing against
       while the address is still building a reputation. */
    quota:    (function(){ try{ return MailApp.getRemainingDailyQuota(); }catch(e){ return null; } })()
  };
}

/* ==========================================================================
   ADMIN: guests
   ========================================================================== */

/* writeGuest does the sheet work and nothing else: no metrics, no reading
   the whole dataset back. The callers decide when to do those, once. */

/* Rows move whenever anyone deletes or sorts, so a guest is always found by
   id. Returns 0 when that guest is gone. */
function guestRowById(id){
  var v = rows(SH.GUESTS);
  for(var i=0;i<v.length;i++){ if(String(v[i][G.GID]).trim() === String(id).trim()) return i+2; }
  return 0;
}
var STALE = {ok:false, stale:true,
             error:'That guest was changed or removed somewhere else, so nothing was saved. The list has been reloaded; please make the change again.'};
/* Anything wrong with an edit, found before a single cell is written. */
function guestProblem(g){
  if(!g.id && g.row) return {ok:false, stale:true, error:'This page is out of date. Please refresh it and try again.'};
  if(g.id && !guestRowById(g.id)) return STALE;
  if((!g.id || g.party !== undefined) && !/^(?!0+$)\d{1,4}$/.test(String(g.party||'').trim()))
    return {ok:false, error:'Every guest needs a party number, from 1 to 9999.'};
  return null;
}
/* When a guest moves house their address goes with them, unless someone still
   in the old party uses it too. */
function moveEmail(cell, from, to){ emailsIn(cell).forEach(function(e){ moveOneEmail(e, from, to); }); }
function moveOneEmail(email, from, to){
  var low = email.toLowerCase(), s = sheet(SH.PARTIES);
  var split = function(v){ return String(v||'').split(/[,;]/).map(function(x){ return x.trim(); }).filter(String); };
  var shared = rows(SH.GUESTS).some(function(r){
    return pad(r[G.PARTY]) === from && emailsIn(r[G.EMAIL]).some(function(e){ return e.toLowerCase() === low; }); });
  var a = partyRowById(from), b = partyRowById(to);
  if(a && !shared){
    var ca = s.getRange(a, P.EMAILS+1);
    ca.setNumberFormat('@').setValue(split(ca.getValue()).filter(function(x){ return x.toLowerCase() !== low; }).join(', '));
  }
  if(b){
    var cb = s.getRange(b, P.EMAILS+1), list = split(cb.getValue());
    if(!list.some(function(x){ return x.toLowerCase() === low; })) list.push(email);
    cb.setNumberFormat('@').setValue(list.join(', '));
  }
}

/* Only the fields that were sent are changed; everything else on the row,
   including a reply that arrived a moment ago, is left as it stands. */
function writeGuest(g, knownParties){
  var bad = guestProblem(g);
  if(bad) return bad;
  var s = sheet(SH.GUESTS);
  var row = g.id ? guestRowById(g.id) : 0;
  if(row && g.party === undefined) g.party = s.getRange(row, G.PARTY+1).getValue();
  var party = pad(g.party);
  if(!party) return {ok:false, error:'Every guest needs a party number.'};

  if(!knownParties || !knownParties[party]){
    ensureParty(party);
    if(knownParties) knownParties[party] = true;
  }

  var isNew = !row;
  var before = null, keepStamp = '';

  if(isNew){
    row = firstFreeGuestRow(s);
    needRow(s, row);
    g.id = 'g-' + party + '-' + Utilities.getUuid().slice(0,6);
  } else {
    var cur = s.getRange(row,1,1,GUEST_COLS).getValues()[0];
    before = { party:pad(cur[G.PARTY]), prefix:String(cur[G.PREFIX]||''), first:String(cur[G.FIRST]||''), last:String(cur[G.LAST]||''),
               email:String(cur[G.EMAIL]||''), phone:String(cur[G.PHONE]||''),
               attending:normAttend(cur[G.ATTENDING]), meal:String(cur[G.MEAL]||''),
               scope:normScope(cur[G.SCOPE]), diet:String(cur[G.DIET]||''), notes:String(cur[G.NOTES]||'') };
    keepStamp = cur[G.UPDATED] || '';
    for(var k in before){ if(g[k] === undefined) g[k] = before[k]; }
  }

  var name = (String(g.first||'').trim()+' '+String(g.last||'').trim()).trim();
  var attending = g.attending === 'yes' ? 'Yes' : g.attending === 'no' ? 'No' : '';
  var changedReply = isNew || (before && before.attending !== normAttend(attending));

  /* text format everywhere but the timestamp, so a phone like +55 11 9... */
  /* is stored as text instead of being read as a formula                  */
  s.getRange(row,1,1,G.UPDATED).setNumberFormat('@');
  s.getRange(row,G.GID+1,1,2).setNumberFormat('@');
  s.getRange(row,1,1,GUEST_COLS).setValues([[
    party, String(g.prefix||'').trim(), String(g.first||'').trim(), String(g.last||'').trim(),
    String(g.email||'').trim(), String(g.phone||'').trim(),
    attending, String(g.meal||''), normScope(g.scope), String(g.diet||''),
    changedReply ? new Date() : keepStamp,
    g.id, String(g.notes||'')
  ]]);

  if(isNew){
    logChange(party, name || '(unnamed)', 'Guest added', '', name || '(blank row)', 'admin');
  } else {
    if(before.party !== party){
      logChange(party, name, 'Moved party', before.party, party, 'admin');
      moveEmail(g.email, before.party, party);
    }
    if(before.attending !== normAttend(attending))
      logChange(party, name, 'Attending', before.attending || '(no reply)', normAttend(attending) || '(cleared)', 'admin');
    if(before.meal  !== String(g.meal||''))  logChange(party, name, 'Meal',  before.meal  || '(none)', String(g.meal||'')  || '(none)', 'admin');
    if(before.scope !== normScope(g.scope))  logChange(party, name, 'Coming to', before.scope || '(none)', normScope(g.scope) || '(none)', 'admin');
    if(before.diet  !== String(g.diet||''))  logChange(party, name, 'Dietary notes', before.diet || '(none)', String(g.diet||'') || '(none)', 'admin');
    if(before.email !== String(g.email||'').trim()) logChange(party, name, 'Email', before.email || '(none)', String(g.email||'') || '(none)', 'admin');
    if(before.phone !== String(g.phone||'').trim()) logChange(party, name, 'Phone', before.phone || '(none)', String(g.phone||'') || '(none)', 'admin');
    if(before.prefix !== String(g.prefix||'').trim()) logChange(party, name, 'Prefix', before.prefix || '(none)', String(g.prefix||'').trim() || '(none)', 'admin');
    var oldName = (before.first+' '+before.last).trim();
    if(oldName !== name) logChange(party, name, 'Name', oldName || '(blank)', name || '(blank)', 'admin');
  }
  return {ok:true, row:row, id:g.id};
}

function adminSaveGuest(b){
  beginBatch();
  var r = writeGuest(b.guest || {});
  if(!r.ok){ endBatch(); return r; }
  refreshPartyMetrics();
  endBatch();
  return {ok:true, row:r.row, id:r.id, data:adminData(b.light)};
}

function removeGuest(id){
  var s = sheet(SH.GUESTS), row = guestRowById(id);
  if(!row) return;                          /* already gone, which is what was wanted */
  var cur = s.getRange(row,1,1,GUEST_COLS).getValues()[0];
  var name = (String(cur[G.FIRST]||'')+' '+String(cur[G.LAST]||'')).trim();
  logChange(pad(cur[G.PARTY]), name, 'Guest removed', name || '(blank row)', '', 'admin');
  s.deleteRow(row);
}

function adminDeleteGuest(b){
  if(!b.id) return {ok:false, stale:true, error:'This page is out of date. Please refresh it and try again.'};
  beginBatch();
  removeGuest(b.id);
  refreshPartyMetrics();
  endBatch();
  return {ok:true, data:adminData(b.light)};
}

/* A row only counts as free when the whole record is empty, so a row typed
   straight into the sheet can never be written over. */
function firstFreeGuestRow(s){
  var n = Math.max(s.getMaxRows() - 1, 1);
  var v = s.getRange(2, 1, n, GUEST_COLS).getValues();
  for(var i=0;i<v.length;i++){
    var r = v[i];
    var empty = !String(r[G.PARTY]||'').trim() && !String(r[G.FIRST]||'').trim() &&
                !String(r[G.LAST]||'').trim()  && !String(r[G.EMAIL]||'').trim() &&
                !String(r[G.PHONE]||'').trim() && !String(r[G.GID]||'').trim();
    if(empty) return i+2;
  }
  return n + 2;
}

function firstFreeRow(s, col){
  var n = Math.max(s.getMaxRows() - 1, 1);
  var v = s.getRange(2, col, n, 1).getValues();
  for(var i=0;i<v.length;i++){ if(String(v[i][0]).trim() === '') return i+2; }
  return n + 2;
}

/* ==========================================================================
   ADMIN: parties
   ========================================================================== */

function ensureParty(party){
  var s = sheet(SH.PARTIES), v = rows(SH.PARTIES);
  for(var i=0;i<v.length;i++){ if(pad(v[i][P.PARTY]) === party) return i+2; }

  var used = {}; v.forEach(function(r){ if(r[P.TOKEN]) used[String(r[P.TOKEN])] = true; });
  var t; do { t = newToken(); } while(used[t]);

  var row = firstFreeRow(s, 1);
  needRow(s, row);
  s.getRange(row,1).setNumberFormat('@');
  s.getRange(row, P.PARTY+1).setValue(party);
  s.getRange(row, P.NAME+1).setValue('Party ' + party);
  s.getRange(row, P.OPEN+1).insertCheckboxes();
  s.getRange(row, P.OPEN+1).setValue(false);          /* closed until invited */
  s.getRange(row, P.TOKEN+1).setValue(t);
  s.getRange(row, P.LINK+1).setValue(siteUrl() + '/?i=' + t);
  s.getRange(row, P.WAVE+1).setValue(1);
  return row;
}

function partyRowById(party){
  var v = rows(SH.PARTIES);
  for(var i=0;i<v.length;i++){ if(pad(v[i][P.PARTY]) === pad(party)) return i+2; }
  return 0;
}

function writeParty(p){
  var id = pad(p.party);
  if(!id) return {ok:false, error:'A party needs a number.'};
  var row = partyRowById(id) || ensureParty(id);
  var s = sheet(SH.PARTIES);
  var cur = s.getRange(row,1,1,PARTY_COLS).getValues()[0];
  /* only what was sent is changed */
  if(p.name === undefined)     p.name = String(cur[P.NAME]||'');
  if(p.open === undefined)     p.open = isTrue(cur[P.OPEN]);
  if(p.wave === undefined)     p.wave = cur[P.WAVE];
  if(p.deadline === undefined) p.deadline = cur[P.DEADLINE];
  if(p.emails === undefined)   p.emails = String(cur[P.EMAILS]||'');
  if(p.admin === undefined)    p.admin = String(cur[P.ADMIN]||'');

  if(isTrue(cur[P.OPEN]) !== !!p.open)
    logChange(id, '', 'RSVP open', isTrue(cur[P.OPEN]) ? 'yes' : 'no', p.open ? 'yes' : 'no', 'admin');
  if(ymd(cur[P.DEADLINE]) !== ymd(p.deadline))
    logChange(id, '', 'RSVP deadline', ymd(cur[P.DEADLINE]) || '(none)', ymd(p.deadline) || '(none)', 'admin');
  if(String(cur[P.NAME]||'') !== String(p.name||''))
    logChange(id, '', 'Party name', String(cur[P.NAME]||'') || '(none)', String(p.name||'') || '(none)', 'admin');

  s.getRange(row, P.NAME+1).setNumberFormat('@').setValue(String(p.name||('Party '+id)));
  s.getRange(row, P.OPEN+1).insertCheckboxes();
  s.getRange(row, P.OPEN+1).setValue(!!p.open);
  s.getRange(row, P.WAVE+1).setValue(isNaN(Number(p.wave)) || p.wave === '' ? '' : Number(p.wave));
  s.getRange(row, P.DEADLINE+1).setNumberFormat('@').setValue(ymd(p.deadline));
  s.getRange(row, P.EMAILS+1).setNumberFormat('@').setValue(String(p.emails||''));
  s.getRange(row, P.ADMIN+1).setNumberFormat('@').setValue(String(p.admin||''));
  if(!cur[P.TOKEN]){
    var t = newToken();
    s.getRange(row, P.TOKEN+1).setNumberFormat('@').setValue(t);
    s.getRange(row, P.LINK+1).setNumberFormat('@').setValue(siteUrl() + '/?i=' + t);
  }
  return {ok:true, row:row};
}

function adminSaveParty(b){
  beginBatch();
  var r = writeParty(b.party || {});
  if(!r.ok){ endBatch(); return r; }
  refreshPartyMetrics();
  endBatch();
  return {ok:true, data:adminData(b.light)};
}

/* ==========================================================================
   ONE ROUND TRIP FOR A WHOLE PARTY CARD

   The portal used to save the party and then each guest in turn, which meant
   a separate call to Apps Script per person and a very slow card. This takes
   the lot in one request.
   ========================================================================== */
function adminSavePartyBundle(b){
  /* everything is checked before anything is written */
  var edits = b.guests || [];
  if((b.remove || []).length && !b.removeIds)
    return {ok:false, stale:true, error:'This page is out of date. Please refresh it and try again.'};
  for(var i=0;i<edits.length;i++){ var bad = guestProblem(edits[i]); if(bad) return bad; }

  beginBatch();
  var known = {};
  try{
    if(b.party){
      var pr = writeParty(b.party);
      if(!pr.ok){ endBatch(); return pr; }
      known[pad(b.party.party)] = true;
    }
    edits.forEach(function(g){ writeGuest(g, known); });
    (b.removeIds || []).forEach(removeGuest);
    refreshPartyMetrics();
  } finally { endBatch(); }
  return {ok:true, data:adminData(b.light === false ? false : true)};
}

function adminDeleteParty(b){
  var id = pad(b.party);
  var gs = sheet(SH.GUESTS), gv = rows(SH.GUESTS);
  for(var i=gv.length-1;i>=0;i--){ if(pad(gv[i][G.PARTY]) === id) gs.deleteRow(i+2); }
  var row = partyRowById(id);
  if(row) sheet(SH.PARTIES).deleteRow(row);
  logChange(id, '', 'Party removed', id, '', 'admin');
  refreshPartyMetrics();
  return {ok:true, data:adminData(b.light)};
}

/* Rebuilds the live count formulas on every party row. */
/* One read and one write for the whole column block, rather than four
   range calls per party. */
function refreshPartyMetrics(){
  var p = sheet(SH.PARTIES), n = p.getLastRow() - 1;
  if(n < 1) return;
  var ids = p.getRange(2, P.PARTY+1, n, 1).getValues();
  var out = [];
  for(var i=0;i<n;i++){
    var r = i + 2;
    if(!String(ids[i][0]).trim()){ out.push(['','','']); continue; }
    out.push([
      '=COUNTIF(' + SH.GUESTS + '!$A:$A,TEXT($A' + r + ',"0000"))',
      '=COUNTIFS(' + SH.GUESTS + '!$A:$A,TEXT($A' + r + ',"0000"),' + SH.GUESTS + '!$G:$G,"<>")',
      '=COUNTIFS(' + SH.GUESTS + '!$A:$A,TEXT($A' + r + ',"0000"),' + SH.GUESTS + '!$G:$G,"Yes")'
    ]);
  }
  p.getRange(2, P.INVITED+1, n, 3).setFormulas(out);
}

/* ==========================================================================
   ADMIN: content tables (schedule, FAQ, meals) and config
   The portal sends the whole table back and we rewrite it, which keeps
   reordering, adding and deleting rows simple and atomic.
   ========================================================================== */

var TABLES = {
  schedule: { name: SH.SCHEDULE, cols: 8, textCols: [2,3],
              map: function(r,i){ return [i+1, hhmm(r.start), hhmm(r.end), r.title, r.place, r.note, r.tags, r.visible !== false]; } },
  faq:      { name: SH.FAQ, cols: 4,
              map: function(r,i){ return [i+1, r.q, r.a, r.visible !== false]; } },
  meals:    { name: SH.MEALS, cols: 3,
              map: function(r,i){ return [i+1, r.meal, r.visible !== false]; } },
  templates:{ name: SH.TEMPLATES, cols: 3,
              map: function(r){ return [r.key, r.subject, r.body]; } }
};

function adminSaveRows(b){
  var t = TABLES[b.table];
  if(!t) return {ok:false, error:'Unknown table.'};
  if(b.table === 'schedule'){
    var wrong = (b.rows || []).filter(function(r){
      return String(r.title||'').trim() && (!hhmm(r.start) || !hhmm(r.end)); })[0];
    if(wrong) return {ok:false, error:'"' + wrong.title + '" needs a start and an end time, like 15:30 or 3:30pm. Nothing was saved.'};
  }
  var s = sheet(t.name);
  var last = s.getMaxRows();
  if(last > 1) s.getRange(2,1,last-1,t.cols).clearContent();

  var list = (b.rows || []).filter(function(r){
    return String(r.title || r.q || r.meal || r.key || '').trim();
  });
  if(list.length){
    /* the time columns are written as plain text, so 15:30 stays 15:30 rather
       than becoming a time value the next reader has to guess at */
    (t.textCols || []).forEach(function(c){ s.getRange(2,c,list.length,1).setNumberFormat('@'); });
    s.getRange(2,1,list.length,t.cols).setValues(list.map(t.map));
    if(b.table !== 'templates'){
      var flagCol = t.cols;
      s.getRange(2, flagCol, list.length, 1).insertCheckboxes();
      s.getRange(2, flagCol, list.length, 1).setValues(list.map(function(r){ return [r.visible !== false]; }));
    }
  }
  if(b.table === 'meals') syncMealsToConfig();
  logChange('', '', b.table + ' updated', '', list.length + ' rows', 'admin');
  return {ok:true, data:adminData(b.light)};
}

/* ==========================================================================
   MEALS: the Meals tab and the "Meal Options" setting are the same thing,
   so editing either one rewrites the other. The Meals tab is the richer of
   the two (it has a Show checkbox), so it wins when both could apply.
   ========================================================================== */
function mealList(){
  return rows(SH.MEALS)
    .filter(function(r){ return String(r[1]).trim() && isTrue(r[2]); })
    .sort(function(a,b){ return Number(a[0]||0) - Number(b[0]||0); })
    .map(function(r){ return String(r[1]).trim(); });
}
function syncMealsToConfig(){
  setCfg('Meal Options', mealList().join(', '));
}
function syncConfigToMeals(text){
  var wanted = String(text||'').split(',').map(function(x){ return x.trim(); }).filter(String);
  /* nothing to do if the two already agree */
  var visible = mealList();
  if(visible.length === wanted.length && visible.every(function(m,i){ return m === wanted[i]; })) return;

  /* meals that are hidden stay on the list, still hidden */
  var hidden = rows(SH.MEALS).filter(function(r){ return String(r[1]).trim() && !isTrue(r[2]); })
    .map(function(r){ return String(r[1]).trim(); }).filter(function(m){ return wanted.indexOf(m) === -1; });
  var all = wanted.map(function(m){ return [m, true]; }).concat(hidden.map(function(m){ return [m, false]; }));
  var s = sheet(SH.MEALS), last = s.getMaxRows();
  if(last > 1) s.getRange(2,1,last-1,3).clearContent();
  if(all.length){
    s.getRange(2,1,all.length,3).setValues(all.map(function(m,i){ return [i+1, m[0], m[1]]; }));
    s.getRange(2,3,all.length,1).insertCheckboxes();
    s.getRange(2,3,all.length,1).setValues(all.map(function(m){ return [m[1]]; }));
  }
}

/* Settings that would quietly break the site if mistyped. */
function configProblem(k, v){
  v = String(v === null || v === undefined ? '' : v).trim();
  if(k === 'Time Zone' && !/^[+-]\d{2}:\d{2}$/.test(v)) return 'Time Zone needs to look like -07:00.';
  if(k === 'Countdown To' && v && !hhmm(v)) return 'Countdown To needs a time like 15:30.';
  if(k === 'Wedding Date' && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'Wedding Date needs to look like 2027-07-11.';
  if(k === 'RSVP Deadline' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return 'RSVP Deadline needs to look like 2027-04-15, or be blank.';
  if(k === 'RSVP Open' && !/^(true|false)$/i.test(v)) return 'RSVP Open needs to be TRUE or FALSE.';
  return '';
}

function adminSaveConfig(b){
  var list = b.config || [];
  for(var i=0;i<list.length;i++){
    var why = configProblem(String(list[i].key||'').trim(), list[i].value);
    if(why) return {ok:false, error:why + ' Nothing was saved.'};
  }
  var meals = null;
  (b.config || []).forEach(function(c){
    var k = String(c.key||'').trim();
    if(!k) return;
    if(k === 'Meal Options'){ meals = c.value; return; }   /* handled below */
    setCfg(k, c.value);
  });
  /* editing Meal Options here rewrites the Meals tab, then we read it back
     so the two can never drift apart */
  if(meals !== null){ syncConfigToMeals(meals); syncMealsToConfig(); }
  logChange('', '', 'Settings updated', '', '', 'admin');
  return {ok:true, data:adminData(b.light)};
}

/* ==========================================================================
   EMAIL
   One wrapper so every message looks like the website. The body accepts
   blank-line paragraphs, {{name}} {{names}} {{link}} {{deadline}}, and
   [[Button label]] which becomes a rose button pointing at that party's
   own invitation link.
   ========================================================================== */

function esc(s){
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function previewParty(partyId){
  var row = partyId ? partyRowById(partyId) : 0;
  if(row) return partyForMail(row);
  return { partyId:'0000', label:'The Sample Family', names:'Mr. Alex Sample and Ms. Sam Sample',
           link: siteUrl() + '/?i=preview1', deadline:'' };
}

function partyForMail(row){
  var pv = sheet(SH.PARTIES).getRange(row,1,1,PARTY_COLS).getValues()[0];
  var id = pad(pv[P.PARTY]);
  var guests = rows(SH.GUESTS).filter(function(g){ return pad(g[G.PARTY]) === id; });
  var label = partyLabel(pv[P.NAME], id, guests);
  /* with prefixes: "Mrs. Mary Wong and Mr. David Wong". Without: first names. */
  var names = formalNames(guests) ||
              joinNames(guests.map(function(g){ return String(g[G.FIRST]||'').trim(); }).filter(String));
  return {
    row: row, partyId: id,
    label: label,
    named: guests.some(plainName),
    closed: closedBecause(pv, rsvpRules()),
    sent: pv[P.SENT], reminded: pv[P.REMINDED],
    names: names,
    /* Built from this party's own token. A stored link that has lost its token
       (an old row, a stray paste) is ignored rather than sent to a guest. */
    link: (function(){
             var tok = String(pv[P.TOKEN]||'').trim();
             var stored = String(pv[P.LINK]||'').trim();
             if(tok && stored && stored.indexOf(tok) !== -1) return stored;
             return tok ? siteUrl() + '/?i=' + tok : siteUrl();
           })(),
    deadline: prettyDate(pv[P.DEADLINE] || cfg('RSVP Deadline','')),
    emails: emailsIn(pv[P.EMAILS])
  };
}

function fillTokens(text, party){
  return String(text||'')
    .replace(/\{\{\s*name\s*\}\}/gi,     party.label)
    .replace(/\{\{\s*names\s*\}\}/gi,    party.names || party.label)
    .replace(/\{\{\s*link\s*\}\}/gi,     party.link)
    .replace(/\{\{\s*deadline\s*\}\}/gi, party.deadline || 'your earliest convenience');
}

function renderEmail(subject, body, party){
  var filled = fillTokens(body, party);

  /* A [[Label]] line becomes a button pointing at this party's own link. It is
     recognised on any line of its own, not only when a blank line happens to
     sit either side of it, because that is easy to lose while editing. */
  function button(label){
    /* The address is written out under the button as well. It helps a guest
       whose mail client strips the styling, and a mail full of styled links
       with no readable address is a shape spam filters distrust. */
    return '<p style="margin:30px 0 8px;text-align:center">'+
      '<a href="'+esc(party.link)+'" style="display:inline-block;background:#9B5F57;color:#ffffff;'+
      'padding:15px 34px;text-decoration:none;letter-spacing:3px;font-size:11px;'+
      'text-transform:uppercase;font-family:Helvetica,Arial,sans-serif">'+esc(label.trim())+'</a></p>'+
      '<p style="margin:0 0 26px;text-align:center;font-size:13px;line-height:1.6;color:#7C6862;'+
      'font-family:Helvetica,Arial,sans-serif">or open <a href="'+esc(party.link)+'" '+
      'style="color:#9B5F57">'+esc(party.link)+'</a></p>';
  }
  function para(lines){
    if(!lines.length) return '';
    var text = esc(lines.join('\n').trim()).replace(/\n/g,'<br>');
    /* a link left in the text as plain words is still worth clicking */
    text = text.replace(/https?:\/\/[^\s<]+/g, function(u){
      return '<a href="'+u+'" style="color:#9B5F57">'+u+'</a>';
    });
    return '<p style="margin:0 0 16px;font-size:16px;line-height:1.65;color:#3A2E2B">'+text+'</p>';
  }

  var blocks = filled.split(/\n\s*\n/).map(function(chunk){
    var out = [], held = [];
    chunk.split('\n').forEach(function(line){
      var btn = line.match(/^\s*\[\[(.+?)\]\]\s*$/);
      if(btn){ out.push(para(held)); held = []; out.push(button(btn[1])); }
      else held.push(line);
    });
    out.push(para(held));
    return out.join('');
  }).join('');

  return [
'<div style="margin:0;padding:24px 12px;background:#F4EAE4;font-family:Georgia,\'Times New Roman\',serif">',
'  <div style="max-width:560px;margin:0 auto;background:#FFFCFA;border:1px solid #E3D2B4">',
'    <div style="padding:34px 34px 10px;text-align:center">',
'      <div style="font-family:Georgia,serif;font-size:30px;color:#9B5F57;letter-spacing:1px">',
'        N<span style="color:#C6A97A;font-style:italic"> &amp; </span>E</div>',
'      <div style="margin:16px auto 0;height:1px;width:120px;background:#E3D2B4"></div>',
'    </div>',
'    <div style="padding:14px 34px 30px">', blocks, '</div>',
'    <div style="padding:22px 34px 30px;background:#EFE1DA;text-align:center;',
'                font-family:Helvetica,Arial,sans-serif;font-size:11px;letter-spacing:2px;',
'                text-transform:uppercase;color:#7C6862;line-height:2">',
'      Natalie &amp; Eric &middot; July 11, 2027<br>',
'      Riverway Clubhouse &middot; Burnaby, BC<br>',
'      <a href="mailto:'+esc(sendAsAddress())+'" style="color:#9B5F57;letter-spacing:1px">'+esc(sendAsAddress())+'</a>',
'    </div>',
'  </div>',
'</div>'
  ].join('\n');
}

function plainFallback(body, party){
  return fillTokens(body, party).replace(/\[\[(.+?)\]\]/g, '$1: ' + party.link);
}

/* ==========================================================================
   ADMIN: send email to selected parties
   kind: invite | reminder | custom
   An invite also opens that party's RSVP, which is what makes invite waves
   work: a party stays closed and undiscoverable until its invitation goes out.
   ========================================================================== */

function adminSend(b){
  var ids = (b.partyIds || []).map(pad).filter(String);
  if(!ids.length) return {ok:false, error:'Pick at least one party.'};
  if(!String(b.subject||'').trim()) return {ok:false, error:'The email needs a subject.'};
  if(!String(b.body||'').trim())    return {ok:false, error:'The email needs a body.'};

  var kind = b.kind || 'custom';
  var s = sheet(SH.PARTIES);
  var sent = [], skipped = [], failed = [], again = !!b.resend;
  var hasLink = /\[\[.+?\]\]|\{\{\s*link\s*\}\}/i.test(String(b.body));
  var left = 100;
  try{ left = MailApp.getRemainingDailyQuota(); }catch(e){}

  /* Guests cannot reply while a send is running, so each request stays short.
     The portal sends a long list a few parties at a time. */
  if(ids.length > 5){
    ids.slice(5).forEach(function(id){ skipped.push(id + ' (not sent yet, refresh the portal and send again)'); });
    ids = ids.slice(0,5);
  }

  ids.forEach(function(id){
    var row = partyRowById(id);
    if(!row){ skipped.push(id + ' (no such party)'); return; }
    var party = partyForMail(row);
    var skip = function(why){ skipped.push(party.label + ' (' + why + ')'); };
    if(!party.emails.length) return skip('no email address');
    if(!party.named)         return skip('no named guests, so there would be nobody to RSVP for');

    if(kind === 'invite'){
      if(party.sent && !again) return skip('already invited');
      /* sending opens the party's own lock, but not the other two */
      if(party.closed && party.closed !== 'their RSVP is closed') return skip(party.closed);
    } else if(hasLink && party.closed){
      return skip(party.closed + ', so the link would not work for them');
    }
    if(kind === 'reminder' && !again && party.reminded &&
       Date.now() - new Date(party.reminded).getTime() < 24*3600*1000) return skip('reminded in the last day');

    try{
      var opts = mailOptions();
      opts.htmlBody = renderEmail(b.subject, b.body, party);

      /* Addressed to the party itself, with us copied in. */
      var cc = ccAddresses().filter(function(a){
        /* never copy an address that is already a recipient of this one */
        return party.emails.map(function(e){ return e.toLowerCase(); }).indexOf(a.toLowerCase()) === -1;
      });
      if(cc.length) opts.cc = cc.join(',');

      var need = party.emails.length + cc.length;
      if(need > left){ failed.push(party.label + " (over today's Gmail limit, try again tomorrow)"); return; }

      GmailApp.sendEmail(party.emails.join(','),
                         fillTokens(b.subject, party),
                         plainFallback(b.body, party),
                         opts);

      left -= need;

      if(kind === 'invite'){
        s.getRange(row, P.SENT+1).setValue(new Date());
        s.getRange(row, P.OPEN+1).insertCheckboxes();
        s.getRange(row, P.OPEN+1).setValue(true);
        logChange(id, '', 'Invitation sent', '', party.emails.join(', '), 'admin');
        logChange(id, '', 'RSVP open', 'no', 'yes', 'admin (invite sent)');
        SpreadsheetApp.flush();
      } else if(kind === 'reminder'){
        s.getRange(row, P.REMINDED+1).setValue(new Date());
        logChange(id, '', 'Reminder sent', '', party.emails.join(', '), 'admin');
      } else if(kind === 'thanks' || kind === 'thanks-gift'){
        s.getRange(row, P.THANKED+1).setValue(new Date());
        logChange(id, '', 'Thank you email sent',
                  kind === 'thanks-gift' ? '' : '',
                  kind === 'thanks-gift' ? 'with gift' : 'no gift', 'admin');
      } else {
        logChange(id, '', 'Email sent', String(b.subject).slice(0,80), party.emails.join(', '), 'admin');
      }
      sent.push(party.label);
      /* a beat between sends: a hundred near-identical messages fired off in
         one breath is exactly the shape a bulk filter looks for */
      Utilities.sleep(1500);
    }catch(err){
      failed.push(party.label + ' (' + msg(err) + ')');
    }
  });

  SpreadsheetApp.flush();
  return {ok:true, sent:sent, skipped:skipped, failed:failed, data:adminData(true)};
}

/* ==========================================================================
   SETUP  -  run once, and again after any schema change. Safe to re-run:
   it never destroys guest data and migrates the older Parties layout.
   ========================================================================== */

function setup(){
  var s = ss();
  s.setSpreadsheetTimeZone('America/Vancouver');

  /* ---------- Guests ---------- */
  var g = s.getSheetByName(SH.GUESTS) || s.insertSheet(SH.GUESTS, 0);
  /* Coming To arrived after the first guests did, so make room for it without
     disturbing what is already in the sheet. */
  ensurePrefixColumn(g);
  insertColumnFor(g, 'Coming To', 'Meal');
  if(g.getMaxColumns() < GUEST_COLS) g.insertColumnsAfter(g.getMaxColumns(), GUEST_COLS - g.getMaxColumns());
  g.getRange(1,1,1,GUEST_COLS).setValues([GHEAD]);
  g.getRange('A2:A').setNumberFormat('@');
  styleHeader(g, GUEST_COLS);
  [70,80,120,120,220,150,90,150,230,200,150,150,200].forEach(function(w,i){ g.setColumnWidth(i+1, w); });
  g.setFrozenRows(1);
  g.getRange(2, G.ATTENDING+1, g.getMaxRows()-1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(['Yes','No'], true).setAllowInvalid(true).build());
  g.getRange(2, G.SCOPE+1, g.getMaxRows()-1, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(SCOPES, true).setAllowInvalid(true).build());

  /* ---------- Parties, with migration from the older column order ---------- */
  var p = s.getSheetByName(SH.PARTIES) || s.insertSheet(SH.PARTIES, 1);
  insertColumnFor(p, 'Thank You Sent', 'Reminder Sent');
  insertColumnFor(p, 'Invite Opened', 'Thank You Sent');
  var oldHead = p.getLastColumn() >= 6 ? String(p.getRange(1,6).getValue()).trim() : '';
  if(oldHead === 'Invited'){
    var old = p.getLastRow() > 1 ? p.getRange(2,1,p.getLastRow()-1,12).getValues() : [];
    var moved = old.filter(function(r){ return String(r[0]).trim(); }).map(function(r){
      return [r[0], r[1], r[2], r[3], r[4], 1, '', '', '', '', r[8], r[9], r[10], r[11], '', '', '', ''];
    });
    p.clear();
    if(p.getMaxColumns() < PARTY_COLS) p.insertColumnsAfter(p.getMaxColumns(), PARTY_COLS - p.getMaxColumns());
    p.getRange(1,1,1,PARTY_COLS).setValues([PHEAD]);
    if(moved.length) p.getRange(2,1,moved.length,PARTY_COLS).setValues(moved);
  } else {
    if(p.getMaxColumns() < PARTY_COLS) p.insertColumnsAfter(p.getMaxColumns(), PARTY_COLS - p.getMaxColumns());
    p.getRange(1,1,1,PARTY_COLS).setValues([PHEAD]);
  }
  p.getRange('A2:A').setNumberFormat('@');
  styleHeader(p, PARTY_COLS);
  [70,190,95,100,290,60,120,75,75,85,220,240,140,120,130,130,130,200]
    .forEach(function(w,i){ p.setColumnWidth(i+1, w); });
  p.setFrozenRows(1);
  var pn = Math.max(p.getLastRow()-1, 1);
  p.getRange(2, P.OPEN+1, pn, 1).insertCheckboxes();
  p.getRange(2, P.OPEN+1, pn, 1).setHorizontalAlignment('center');
  p.getRange(2, P.DEADLINE+1, pn, 1).setNumberFormat('@');

  /* ---------- Config ---------- */
  var c = s.getSheetByName(SH.CONFIG) || s.insertSheet(SH.CONFIG, 2);
  if(c.getLastRow() === 0) c.getRange(1,1,1,3).setValues([['Setting','Value','What it does']]);
  c.getRange(1,1,1,3).setValues([['Setting','Value','What it does']]);
  seedConfig([
    ['RSVP Open','TRUE','Master switch. FALSE closes RSVPs for everyone, whatever the Parties tab says.'],
    ['RSVP Deadline','','Optional, yyyy-mm-dd, e.g. 2027-04-15. Replies close at the end of that day (Vancouver time). A party can have its own.'],
    ['Site URL','https://natalie-eric.website','Used to build each party invite link.'],
    ['Wedding Date','2027-07-11','The day itself. Drives the countdown and every calendar entry.'],
    ['Time Zone','-07:00','Vancouver runs at -07:00 in July. Calendar entries are written against this.'],
    ['Countdown To','15:30','Clock time the front page counts down to, 24 hour. The ceremony arrival time by default.'],
    ['Venue','Riverway Clubhouse','Shown on the schedule and in calendar entries.'],
    ['Venue Address','9001 Bill Fox Way, Burnaby, BC V5J 5J3','Used for the map and calendar entries.'],
    ['Notify Email','natalie.eric.2027@gmail.com','Where RSVP notifications go.'],
    ['Notify On RSVP','TRUE','FALSE stops the notification emails.'],
    ['Send As','natalie.eric.2027@gmail.com','The Gmail alias every email is sent from. Must be a verified alias on this account.'],
    ['CC Addresses','','Copied on every email to a guest, comma separated. Each one counts towards the 100 a day Gmail allows. Blank copies nobody.']
  ]);
  styleHeader(c, 3);
  [170,330,560].forEach(function(w,i){ c.setColumnWidth(i+1, w); });
  c.setFrozenRows(1);
  c.getRange('C2:C').setWrap(true);

  /* ---------- Schedule ---------- */
  var sc = s.getSheetByName(SH.SCHEDULE) || s.insertSheet(SH.SCHEDULE);
  if(sc.getLastRow() === 0){
    sc.getRange(1,1,1,8).setValues([['Order','Start','End','Title','Location','Note','Tags','Visible']]);
    sc.getRange(2,1,5,8).setValues([
      [1,'11:00','12:00','Chinese Tea Ceremony','Riverway Clubhouse','Family and bridal party only.','Formal attire',true],
      [2,'15:30','17:00','Wedding Ceremony','Riverway Clubhouse','Guests arrive at 3:30pm. The ceremony begins promptly at 4pm.','Formal attire',true],
      [3,'17:00','18:00','Cocktail Hour','Riverway Clubhouse','','Formal attire',true],
      [4,'18:00','21:00','Dinner & Reception','Riverway Clubhouse','','Formal attire',true],
      [5,'21:30','23:59','Dancing','Riverway Clubhouse','','Formal attire',true]
    ]);
  }
  sc.getRange(1,1,1,8).setValues([['Order','Start','End','Title','Location','Note','Tags','Visible']]);
  styleHeader(sc, 8);
  [60,70,70,220,180,380,180,80].forEach(function(w,i){ sc.setColumnWidth(i+1, w); });
  sc.setFrozenRows(1);
  sc.getRange(2,8,Math.max(sc.getLastRow()-1,1),1).insertCheckboxes();
  sc.getRange('B2:C').setNumberFormat('@');

  /* ---------- FAQ ---------- */
  var f = s.getSheetByName(SH.FAQ) || s.insertSheet(SH.FAQ);
  if(f.getLastRow() === 0){
    f.getRange(1,1,1,4).setValues([['Order','Question','Answer','Visible']]);
    f.getRange(2,1,7,4).setValues([
      [1,"What's the RSVP deadline?", 'Please RSVP at your earliest convenience so we can get an accurate headcount.', true],
      [2,'Can I bring a guest?', 'Check your invitation to see if you have a plus one.', true],
      [3,'Are kids welcome?', "We love your little ones. To keep the day intimate, children are welcome only if they're named on your invitation, and you'll find everyone we've saved a seat for listed right there. If you're ever unsure who's included, just reach out and we're happy to help.", true],
      [4,'Where can I park?', 'Riverway Clubhouse has limited parking on site, so we recommend taking an Uber or Lyft.', true],
      [5,'What should I wear?', "We'd love to see you in formal attire, think long dresses for the ladies, and suit and tie for the gentlemen.", true],
      [6,'Is the wedding indoors or outdoors?', 'Our wedding ceremony is outdoors, but our reception will be indoors.', true],
      [7,"I'm travelling from Brazil, do I need a visa for Canada?",
        '<p>Usually an eTA rather than a full visa, as long as you are flying in. Brazilian passport holders can apply for an <b>eTA</b> (about CAD $7, approved online, often within minutes) if you either hold a valid US non-immigrant visa on the day you apply, or have held a Canadian visitor visa in the past 10 years.</p><p>Two things worth knowing:</p><ul><li>The eTA only covers arrival <b>by air</b>. If you are driving or coming by bus, train or boat, you need a visitor visa instead.</li><li>Your US visa needs to be valid on the day you apply for the eTA, but it does not have to still be valid when you travel.</li></ul><p>If neither applies to you, you will need a visitor visa, which takes considerably longer and includes biometrics, so please start early. We are happy to send a letter of invitation if it helps.</p>', true]
    ]);
  }
  f.getRange(1,1,1,4).setValues([['Order','Question','Answer','Visible']]);
  styleHeader(f, 4);
  [60,320,760,80].forEach(function(w,i){ f.setColumnWidth(i+1, w); });
  f.setFrozenRows(1);
  f.getRange(2,4,Math.max(f.getLastRow()-1,1),1).insertCheckboxes();
  f.getRange('C2:C').setWrap(true);

  /* ---------- Meals ---------- */
  var m = s.getSheetByName(SH.MEALS) || s.insertSheet(SH.MEALS);
  if(m.getLastRow() === 0){
    m.getRange(1,1,1,3).setValues([['Order','Meal','Visible']]);
    m.getRange(2,1,3,3).setValues([[1,'Steak & Lobster',true],[2,'Fish',true],[3,'Vegetarian',true]]);
  }
  m.getRange(1,1,1,3).setValues([['Order','Meal','Visible']]);
  styleHeader(m, 3);
  [60,260,80].forEach(function(w,i){ m.setColumnWidth(i+1, w); });
  m.setFrozenRows(1);
  m.getRange(2,3,Math.max(m.getLastRow()-1,1),1).insertCheckboxes();

  /* ---------- Log ---------- */
  var l = s.getSheetByName(SH.LOG) || s.insertSheet(SH.LOG);
  if(l.getLastRow() === 0) l.appendRow(['When','Party','Guest','What changed','From','To','By']);
  l.getRange(1,1,1,7).setValues([['When','Party','Guest','What changed','From','To','By']]);
  styleHeader(l, 7);
  [160,70,190,190,240,240,160].forEach(function(w,i){ l.setColumnWidth(i+1, w); });
  l.setFrozenRows(1);

  /* ---------- Templates ---------- */
  var t = s.getSheetByName(SH.TEMPLATES) || s.insertSheet(SH.TEMPLATES);
  if(t.getLastRow() === 0){
    t.getRange(1,1,1,3).setValues([['Key','Subject','Body']]);
    t.getRange(2,1,3,3).setValues([
      ['invite', "You're invited to Natalie & Eric's wedding",
       "Dear {{names}},\n\nTogether with our families, we would love for you to join us as we get married on Sunday, July 11th 2027 at Riverway Clubhouse in Burnaby, BC.\n\nEverything you need is on our website, and the link below is unique to your party, so you can RSVP for everyone in it.\n\n[[Open Invitation]]\n\nWe cannot wait to celebrate with you.\n\nWith love,\nNatalie & Eric"],
      ['reminder', 'A gentle nudge about our wedding RSVP',
       "Dear {{names}},\n\nWe are starting to firm up numbers for July 11th and noticed we have not heard from you yet. Whenever you have a moment, your RSVP link is below.\n\n[[RSVP Here]]\n\nNo rush at all, and please just reply to this email if anything is unclear.\n\nWith love,\nNatalie & Eric"],
      ['thanks', 'Thank you',
       "Dear {{names}},\n\nThank you so much for celebrating with us. It meant more than we can put in an email.\n\nWith love,\nNatalie & Eric"]
    ]);
  }
  t.getRange(1,1,1,3).setValues([['Key','Subject','Body']]);
  /* added after the first three, so they are seeded by key rather than by
     rewriting the tab and losing anything Eric has edited */
  seedTemplates([
    ['thanks-gift', 'Thank you, from both of us',
     "Dear {{names}},\n\nThank you so much for celebrating with us, and thank you for your very generous gift. It was so good to have you there, and we are still smiling about it.\n\nWith love,\nNatalie & Eric"],
    ['blank', '', '']
  ]);
  styleHeader(t, 3);
  [120,340,760].forEach(function(w,i){ t.setColumnWidth(i+1, w); });
  t.setFrozenRows(1);
  t.getRange('C2:C').setWrap(true);

  var junk = s.getSheetByName('Sheet1');
  if(junk && s.getSheets().length > 1 && junk.getLastRow() === 0) s.deleteSheet(junk);

  refreshPartyMetrics();
  s.toast('Setup complete. Deploy a new version, then open /admin.','Ready',8);
}

/* The columns later versions of the site added. Checked cheaply wherever they
   are about to be used, so a deploy brings its own schema with it and there is
   no separate migration step to remember — or to forget. */
function ensureSchema(){
  try{
    var g = sheet(SH.GUESTS), p = sheet(SH.PARTIES);
    ensurePrefixColumn(g);
    insertColumnFor(g, 'Coming To', 'Meal');
    insertColumnFor(p, 'Thank You Sent', 'Reminder Sent');
    insertColumnFor(p, 'Invite Opened', 'Thank You Sent');
  }catch(e){}
}

function ensurePrefixColumn(g){ insertColumnFor(g, 'Prefix', 'Party'); }

/* Adds a column that a later version of the site needs, in the right place,
   leaving every existing value where it was. Does nothing if it is already
   there, so setup() stays safe to run again. */
function insertColumnFor(sh, header, after){
  var last = sh.getLastColumn();
  if(last < 1) return false;
  var hdr = sh.getRange(1,1,1,last).getValues()[0].map(function(x){ return String(x).trim(); });
  if(hdr.indexOf(header) !== -1) return false;
  var at = hdr.indexOf(after);
  if(at === -1) return false;
  /* If the column in that place carries a heading we do not know (or none),
     somebody reworded it. Put the heading back; do not add a second column. */
  var known = sh.getName() === SH.GUESTS ? GHEAD : PHEAD;
  if(at + 1 < hdr.length && known.indexOf(hdr[at+1]) === -1){
    sh.getRange(1, at + 2).setValue(header);
    return true;
  }
  sh.insertColumnAfter(at + 1);
  sh.getRange(1, at + 2).setValue(header);
  return true;
}

function seedTemplates(list){
  var t = sheet(SH.TEMPLATES);
  var have = {};
  rows(SH.TEMPLATES).forEach(function(r){ have[String(r[0]).trim().toLowerCase()] = true; });
  list.forEach(function(row){
    if(!have[row[0].toLowerCase()]) t.appendRow(row);
  });
}

function seedConfig(list){
  var c = sheet(SH.CONFIG);
  var have = {};
  rows(SH.CONFIG).forEach(function(r){ have[String(r[0]).trim().toLowerCase()] = true; });
  list.forEach(function(row){
    if(!have[row[0].toLowerCase()]) c.appendRow(row);
  });
}

function styleHeader(sh, cols){
  sh.getRange(1,1,1,cols)
    .setBackground('#8B534C').setFontColor('#FFFFFF')
    .setFontWeight('bold').setFontSize(10).setVerticalAlignment('middle');
  sh.setRowHeight(1, 34);
}

/* Convenience menu inside the spreadsheet. */
function onOpen(){
  SpreadsheetApp.getUi().createMenu('Wedding')
    .addItem('Open the admin portal','openAdmin')
    .addSeparator()
    .addItem('Start a fresh guest list…','startFreshList')
    .addSeparator()
    .addItem('Rebuild counts','refreshPartyMetrics')
    .addItem('Re-run setup','setup')
    .addToUi();
}
function openAdmin(){
  var url = siteUrl() + '/admin/';
  SpreadsheetApp.getUi().showModalDialog(
    HtmlService.createHtmlOutput('<p style="font-family:Arial;font-size:14px">'+
      '<a href="'+url+'" target="_blank">Open the admin portal</a></p>').setHeight(80),
    'Admin');
}
