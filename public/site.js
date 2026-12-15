const screen = document.querySelector('#screen');
const notice = document.querySelector('#notice');
const eventId = location.pathname.split('/')[2];
const eventPath = '/e/' + eventId;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const button = (text, action, primary = false) =>
  `<button type="button" class="button ${primary ? 'primary' : ''}" data-action="${action}">${text}</button>`;
const link = (text, href, primary = false) =>
  `<a class="button ${primary ? 'primary' : ''}" href="${escape(href)}">${text}</a>`;
const tree = '<img class="tree" alt="" src="/assets/tree.png" width="715" height="825">';
const ornament = '<div class="ornament" aria-hidden="true">✧　✦　✧</div>';
let state;
let busy = false;
let pendingPrivateLink = null;
const personSessionKey = 'santa-person:' + eventId;
const inviteKey = id => 'santa-invite:' + id;
const organizerIndex = 'santa-organizer-events';
const participantIndex = 'santa-participant-events';
const eventIdPattern = /^[a-f0-9]{24}$/;

function show(content, theme = 'green') {
  document.documentElement.dataset.page = theme;
  screen.innerHTML = content;
  const heading = screen.querySelector('h1');
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({preventScroll:true});
  }
  window.scrollTo(0,0);
  notice.textContent = '';
}

async function api(action, data, path = eventPath + '/api/') {
  const headers = {};
  const targetId = /^\/e\/([a-f0-9]{24})\/api\/$/.exec(path)?.[1];
  const session = targetId && sessionStorage.getItem('santa-person:' + targetId);
  if (action === 'participant' || (targetId === eventId && targetId &&
      ['mine','edit','manage','settings'].includes(location.hash.slice(1)))) {
    headers['X-Santa-Participant'] = '1';
  }
  if (session) headers.Authorization = 'Bearer ' + session;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(path + action, data === undefined ? {headers} : {
    method:'POST', headers, body:JSON.stringify(data)
  });
  const value = await response.json();
  if (!response.ok) {
    const error = new Error(value.error);
    error.status = response.status;
    throw error;
  }
  return value;
}

function privateUrl(role, access) {
  return location.origin + eventPath + '#access=' + role + '.' + access;
}

function invitationCard(code) {
  return `<label class="copy-field">Invitation Code<input readonly value="${escape(code.match(/.{4}/g).join('-'))}"></label>
    ${button('Copy Invitation Code','copy-invite')}`;
}

function localDate(date) {
  const offset = date.getTimezoneOffset() * 60000;
  return new Date(date.getTime() - offset).toISOString().slice(0,16);
}

function dateLabel(date) {
  return new Intl.DateTimeFormat('en', {month:'long', day:'numeric', timeZone:'UTC'}).format(new Date(date));
}

function details(event) {
  return `<dl class="event-details">
    <div><dt>Gift Budget</dt><dd>${escape(event.budget)}</dd></div>
    <div><dt>Gift Exchange Date</dt><dd>${escape(dateLabel(event.exchange_date))}</dd></div>
    </dl>`;
}

function welcome() {
  show(`<section class="card welcome"><div class="welcome-copy">
    ${ornament}<h1>Santa <br>Tells Me</h1><p class="slogan">Make a wish. Be someone's Santa.</p>
    <div class="actions">${link('Create an Event','#create',true)}${link('Join an Event','#join')}</div>
    </div><div class="tree-wrap" aria-hidden="true"><span class="spark s1">✧</span><span class="spark s2">✷</span>${tree}</div></section>`);
}

function storedIds(index) {
  try {
    const ids = JSON.parse(localStorage.getItem(index) ?? '[]');
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string' && eventIdPattern.test(id)))] : [];
  } catch {
    return [];
  }
}

function rememberEvent(index) {
  try {
    localStorage.setItem(index, JSON.stringify([...new Set([eventId, ...storedIds(index)])]));
  } catch {
    // Private access links remain available when browser storage is blocked.
  }
}

async function myEvents() {
  const sessionIds = Object.keys(sessionStorage).filter(key => key.startsWith('santa-person:'))
    .map(key => key.slice('santa-person:'.length)).filter(id => eventIdPattern.test(id));
  const groups = [
    {role:'organizer', ids:storedIds(organizerIndex)},
    {role:'participant', ids:[...new Set([...storedIds(participantIndex), ...sessionIds])]}
  ];
  const events = new Map();
  const entries = await Promise.all(groups.flatMap(({role,ids}) => ids.map(async id => {
    try {
      const event = await api(role, undefined, '/e/' + id + '/api/');
      return {event,role};
    } catch (error) {
      if (error.status === 403 || error.status === 404) return null;
      throw error;
    }
  })));
  for (const entry of entries.filter(Boolean)) {
    const {event,role} = entry;
    events.set(event.id,{...events.get(event.id), ...event, [role]:true});
  }
  show(`<section class="card result">${ornament}<h1>My Events</h1>
    ${events.size ? `<ul class="my-events">${[...events.values()].map(event => `
      <li><bdi>${escape(event.name)}</bdi>
        <span>${dateLabel(event.exchange_date)} · ${event.drawn ? 'Draw ready' : event.closed ? 'Sign-ups closed' : 'Sign-ups open'}</span>
        <div class="action-row">
          ${event.participant ? link(event.drawn ? 'View My Draw' : 'Open My Event', '/e/' + event.id + '#mine', true) : ''}
          ${event.organizer ? link('Manage Event', '/e/' + event.id + '#manage') : ''}
        </div></li>`).join('')}</ul>`
      : '<p>No events on this browser yet.</p>'}
    <p>To restore an event, open your Private Access Link or Private Organizer Link in this browser.</p>
    </section>`);
}

function eventForm(event) {
  const now = new Date();
  const year = now.getFullYear() + (now > new Date(now.getFullYear(),11,26,23,59) ? 1 : 0);
  const sampleDeadline = new Date(year,11,24,20,0);
  const deadline = event ? new Date(event.deadline) : sampleDeadline > now ? sampleDeadline : new Date(+now + 3600000);
  show(`<section class="card letter"><div class="letter-heading">${ornament}
    <h1>${event ? 'Event Settings' : 'Create an Event'}</h1><img class="envelope" src="/assets/envelope.svg" alt=""></div>
    <form data-form="${event ? 'settings' : 'create'}">
      <label>Event Name<input name="name" maxlength="80" required value="${escape(event?.name)}"></label>
      <label>Gift Budget<input name="budget" maxlength="48" required value="${escape(event?.budget ?? 'around ¥300')}"></label>
      <label>Sign-up Deadline<span class="date-field"><input type="datetime-local" name="deadline" required value="${escape(localDate(deadline))}"></span></label>
      <label>Gift Exchange Date<span class="date-field"><input type="date" name="exchange" required value="${escape(event?.exchange_date ?? year + '-12-26')}"></span></label>
      <button class="button primary" type="submit">${event ? 'Save Settings' : 'Create My Event'}</button>
      ${event ? link('Back to Event','#manage') : ''}
    </form></section>`);
}

function joinForm() {
  show(`<section class="card letter"><div class="letter-heading">${ornament}<h1>Join the Exchange</h1></div>
    <form data-form="open"><label>Invitation Code<input name="code" required maxlength="24" autocapitalize="characters" autocomplete="off" spellcheck="false"></label>
    <button class="button primary" type="submit">Find Event</button></form></section>`);
}

function wishForm(edit = false) {
  const own = edit ? state.me : {};
  show(`<section class="card letter"><div class="letter-heading"><h1>Dear Santa...</h1>
    <p class="slogan">${escape(state.event.name)}</p><img class="envelope" src="/assets/envelope.svg" alt=""></div>
    <form data-form="${edit ? 'edit' : 'join'}">
      <label>Your Name <span aria-hidden="true">*</span><input name="name" maxlength="60" required value="${escape(own.name)}"></label>
      <label>Christmas Wish <span aria-hidden="true">*</span><textarea name="wish" rows="3" maxlength="500" required>${escape(own.wish)}</textarea></label>
      <label>A Little Note <small>optional</small><textarea name="note" rows="2" maxlength="500">${escape(own.note)}</textarea></label>
      <button class="button primary" type="submit">${edit ? 'Save My Wish' : 'Send My Wish'}</button>
      ${edit ? link('Back to Event','#mine') : ''}
    </form></section>`, 'wish');
}

function keyCard() {
  const role = pendingPrivateLink.role;
  show(`<section class="card result">${ornament}<h1>${role === 'person' ? 'Wish sent!' : 'Event created!'}</h1>
    <p class="slogan">${role === 'person' ? 'Your wish is on its way to the North Pole!' : 'Save your private organizer link.'}</p>
    ${role === 'person' ? `<p>Signed, <bdi>${escape(state.me.name)}</bdi></p>` : ''}
    ${details(state.event)}
    ${role === 'manager' ? invitationCard(state.inviteCode) : ''}
    <label class="copy-field">Private ${role === 'person' ? 'Access' : 'Organizer'} Link
      <input readonly id="private-link" value="${escape(pendingPrivateLink.url)}"></label>
    <p>Keep this link private. Use it to return from another device.</p>
    <div class="action-row">${button('Copy Private Link','copy-private',true)}${button('Continue to Event','continue')}</div>
  </section>`);
}

function roster(manager = false) {
  return `<h2>Participants <span>(${state.roster.length})</span></h2>
    ${state.roster.length ? `<ul class="roster">${state.roster.map(person => `
      <li><bdi>${escape(person.name)}</bdi><span>Wish sent</span>
      ${manager && !state.event.drawn ? `<button type="button" data-action="remove" data-id="${escape(person.id)}">Remove</button>` : ''}</li>`).join('')}</ul>`
      : '<p>No wishes yet.</p>'}`;
}

function waiting(manager) {
  const event = state.event;
  const status = event.drawn ? 'Draw ready' : event.closed ? 'Sign-ups closed · Awaiting the draw' : 'Sign-ups open · Awaiting the draw';
  show(`<section class="card waiting"><div class="waiting-art">
    <h1>${manager ? 'Manage the Exchange' : 'Christmas Magic'}</h1><p class="slogan">${escape(event.name)}</p>
    ${tree}</div><div class="waiting-info">
    ${!manager ? "<p>Your wish is on its way to the North Pole!</p>" : ''}
    ${details(event)}<p class="draw-status">${status}</p>${roster(manager)}
    <div class="action-row">
      ${manager ? `${invitationCard(state.inviteCode)}
        ${!event.drawn ? link('Event Settings','#settings') : ''}
        ${!event.closed ? button('Close Sign-ups','close') : ''}
        ${!event.drawn ? button('Start the Draw','draw',true) : ''}
        ${state.me ? link(event.drawn ? 'View My Draw' : 'My Santa Page','#mine') : !event.closed ? link('Join as a Participant','#join') : ''}`
      : `${!event.drawn ? link('Edit My Wish','#edit') : link('Open My Gift','#mine',true)}
        ${state.manager ? link('Manage Event','#manage') : ''}`}
    </div></div></section>`);
}

function drawPage() {
  show(`<section class="card result"><h1>Draw Your Person</h1>
    <p class="slogan">Ready to be someone's Santa?</p>
    <div class="gift-art" aria-hidden="true"><img class="gift-base" src="/assets/gift.svg" alt=""><img class="gift-lid" src="/assets/gift.svg" alt=""></div>
    ${button('Draw My Person','reveal',true)}
    ${state.manager ? link('Manage Event','#manage') : ''}</section>`,'wish');
}

function result(match) {
  const possessive = /s$/iu.test(match.name) ? '’' : '’s';
  show(`<section class="card result">${ornament}
    <h1>You're <bdi>${escape(match.name)}</bdi>${possessive} Santa!</h1>
    <dl class="wish-details"><dt>Christmas Wish</dt><dd>${escape(match.wish)}</dd>
      ${match.note ? `<dt>A Little Note</dt><dd>${escape(match.note)}</dd>` : ''}</dl>
    ${details(state.event)}<p class="secret">Shhh... it's our little secret.</p>
    ${state.manager ? link('Manage Event','#manage') : ''}
    </section>`);
}

async function render() {
  const hash = location.hash.slice(1);
  if (!eventId) {
    if (hash === 'events') await myEvents();
    else if (hash === 'create') eventForm();
    else if (hash === 'join') joinForm();
    else welcome();
    return;
  }
  if (hash === 'signup') {
    const code = sessionStorage.getItem(inviteKey(eventId));
    if (!code) return joinForm();
    state = await api('invitation', {code}, '/api/');
    if (state.event.id !== eventId || state.event.closed) throw new Error('Sign-ups are closed or the invitation code is invalid.');
    return wishForm();
  }
  if (!hash) return joinForm();
  if (hash.startsWith('access=')) {
    const [role, access] = hash.slice(7).split('.');
    history.replaceState(null,'',eventPath);
    const unlocked = await api('access',{role,access});
    if (unlocked.role === 'person') sessionStorage.setItem(personSessionKey,unlocked.session);
    history.replaceState(null,'',eventPath + (unlocked.role === 'manager' ? '#manage' : '#mine'));
  }
  state = await api('state');
  if (state.me) rememberEvent(participantIndex);
  if (state.manager) {
    rememberEvent(organizerIndex);
    if (pendingPrivateLink?.role === 'manager' || location.hash === '#manage' || (!state.me && location.hash !== '#join')) {
      const organizer = await api('organizer');
      state.inviteCode = organizer.inviteCode;
    }
  }
  const page = location.hash.slice(1);
  if (pendingPrivateLink) keyCard();
  else if (state.manager && page === 'settings' && !state.event.drawn) eventForm(state.event);
  else if (state.manager && (page === 'manage' || (!state.me && page !== 'join' && page !== 'mine'))) waiting(true);
  else if (state.me && page === 'edit' && !state.event.drawn) wishForm(true);
  else if (state.me && state.event.drawn && state.me.revealed) result(await api('result'));
  else if (state.me && state.event.drawn) drawPage();
  else if (state.me) waiting(false);
  else if (state.manager && page === 'join' && !state.event.closed) wishForm();
  else if (page === 'mine' || !state.event.closed) show(`<section class="card result">${ornament}<h1>Open your private link</h1><p>Use your Private Access Link to return to your own wish.</p>${link('Join with a code','/#join')}</section>`);
  else show(`<section class="card result">${ornament}<h1>Sign-ups are closed</h1><p>${escape(state.event.name)}</p>
    ${details(state.event)}<p>Already joined? Open your private access link.</p></section>`);
}

async function copy(value) {
  try {
    await navigator.clipboard.writeText(value);
    notice.textContent = 'Link copied.';
  } catch {
    notice.replaceChildren();
    const label = document.createElement('label');
    label.textContent = 'Copy this link ';
    const input = document.createElement('input');
    input.readOnly = true;
    input.value = value;
    label.append(input);
    notice.append(label);
    input.focus();
    input.select();
  }
}

async function run(action, control) {
  if (busy) return;
  busy = true;
  if (control) control.disabled = true;
  try {
    await action();
  } catch (error) {
    if (!screen.firstElementChild) show('<section class="card result"><h1>Santa Tells Me</h1></section>');
    notice.textContent = error.message;
  } finally {
    if (control) control.disabled = false;
    busy = false;
  }
}

screen.addEventListener('submit', event => {
  event.preventDefault();
  const form = event.target;
  const data = Object.fromEntries(new FormData(form));
  const action = form.dataset.form;
  run(async () => {
    if (action === 'open') {
      const {event} = await api('invitation',{code:data.code},'/api/');
      if (event.closed) throw new Error('Sign-ups are closed.');
      sessionStorage.setItem(inviteKey(event.id),data.code);
      const target = '/e/' + event.id + '#signup';
      if (eventId === event.id) {
        history.replaceState(null,'',target);
        await render();
      } else location.assign(target);
      return;
    }
    if (action === 'create' || action === 'settings') data.deadline = new Date(data.deadline).toISOString();
    if (action === 'create') {
      const created = await api('events',data,'/api/');
      location.assign(location.origin + '/e/' + created.eventId + '#created=' + created.access);
      return;
    }
    if (action === 'join' && location.hash === '#signup') data.code = sessionStorage.getItem(inviteKey(eventId));
    const saved = await api(action,data);
    if (action === 'join') {
      sessionStorage.setItem(personSessionKey,saved.session);
      sessionStorage.removeItem(inviteKey(eventId));
      pendingPrivateLink = {role:'person', url:privateUrl('person',saved.access)};
      if (!reducedMotion.matches) {
        form.closest('.letter').querySelector('.envelope').classList.add('seal');
        await new Promise(resolve => setTimeout(resolve,650));
      }
    }
    history.replaceState(null,'',eventPath + (action === 'settings' ? '#manage' : '#mine'));
    await render();
  },event.submitter);
});

screen.addEventListener('click', event => {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  run(async () => {
    const action = control.dataset.action;
    if (action === 'copy-invite') return copy(state.inviteCode.match(/.{4}/g).join('-'));
    if (action === 'copy-private') return copy(pendingPrivateLink.url);
    if (action === 'continue') {
      const role = pendingPrivateLink.role;
      pendingPrivateLink = null;
      history.replaceState(null,'',eventPath + (role === 'manager' ? '#manage' : '#mine'));
      return render();
    }
    if (action === 'reveal') {
      const match = await api('reveal',{});
      if (!reducedMotion.matches) {
        screen.querySelector('.gift-art').classList.add('opened');
        await new Promise(resolve => setTimeout(resolve,850));
      }
      return result(match);
    }
    const prompts = {
      remove:'Remove this participant and revoke their private link?',
      close:'Close sign-ups now?',
      draw:'Start the draw? This locks the participant list and all wishes.'
    };
    if (prompts[action] && confirm(prompts[action])) {
      await api(action,action === 'remove' ? {id:control.dataset.id} : {});
      await render();
    }
  },control);
});

window.addEventListener('hashchange', () => run(render));
if (eventId && location.hash.startsWith('#created=')) {
  pendingPrivateLink = {role:'manager', url:privateUrl('manager',location.hash.slice(9))};
  history.replaceState(null,'',eventPath + '#manage');
}
run(render);
