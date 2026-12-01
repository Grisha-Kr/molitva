const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFileSync, spawn } = require('node:child_process');
const { cp, mkdir, mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { basename, join, resolve } = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

// Запуск из корня: POCKETBASE_BIN=/путь/к/pocketbase node --test tests/access.test.js
const root = resolve(__dirname, '..');
const origin = 'http://127.0.0.1:8091';
const migrations = join(root, 'pb_migrations');
const previousMigration = '1779000001_v27_pdf.js';
const password = randomUUID();
const today = new Date().toISOString().slice(0, 10);
// Однотонный JPEG 40×40 для исходников, круглых фото и миниатюр.
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAoACgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQG/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AhwDcpgAAAAAAAAAAAAAAAH//2Q==', 'base64');

async function request(path, auth, { method = 'GET', body, status = 200, signal } = {}) {
  const headers = {};
  if (auth) headers.Authorization = auth.token;
  if (body && !(body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const response = await fetch(origin + path, { method, headers, body, redirect: 'error', signal: signal || AbortSignal.timeout(6000) });
  assert.equal(response.status, status, `${method} ${path.split('?')[0]}`);
  return response;
}

const records = (name) => `/api/collections/${name}/records`;
const create = async (name, auth, body) => (await request(records(name), auth, { method: 'POST', body })).json();
const view = async (record, auth, query = {}) => (await request(`${records(record.collectionName)}/${record.id}?${new URLSearchParams(query)}`, auth)).json();
const list = async (name, auth, query = {}) => (await (await request(`${records(name)}?${new URLSearchParams(query)}`, auth)).json()).items;
const update = async (record, auth, body, status) => request(`${records(record.collectionName)}/${record.id}`, auth, { method: 'PATCH', body, status });
const remove = async (record, auth, status = 204) => request(`${records(record.collectionName)}/${record.id}`, auth, { method: 'DELETE', status });
const route = async (path, auth, body, status) => request(`/api/molitva/${path}`, auth, { method: 'POST', body, status });
const forRecord = (record) => ({ filter: `id = "${record.id}"` });
const fileToken = async (auth) => (await (await request('/api/files/token', auth, { method: 'POST' })).json()).token;

async function hidden(record, auth) {
  assert.equal((await list(record.collectionName, auth, forRecord(record))).length, 0, record.collectionName);
  await request(`${records(record.collectionName)}/${record.id}`, auth, { status: 404 });
}

function formWithPhotos(fields, ...photos) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  for (const key of photos) form.set(key, new Blob([jpeg], { type: 'image/jpeg' }), `${key}.jpg`);
  return form;
}

async function photo(record, field, token, thumb = '', status = 200) {
  assert.ok(record[field], `${record.collectionName}.${field}`);
  const query = new URLSearchParams();
  if (token) query.set('token', token);
  if (thumb) query.set('thumb', thumb);
  const response = await request(`/api/files/${record.collectionId}/${record.id}/${record[field]}?${query}`, null, { status });
  if (status === 200) {
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.match(response.headers.get('content-type'), /^image\//);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!thumb) assert.deepEqual(bytes, jpeg);
    else assert.ok(bytes.length > 0);
  }
}

async function start(dir, migrationDir) {
  // Не подключаться к экземпляру, который уже занимает тестовый порт.
  const socket = createServer().listen(8091, '127.0.0.1');
  await once(socket, 'listening');
  await new Promise((done) => socket.close(done));
  await mkdir(join(dir, 'media'), { recursive: true });
  const child = spawn(process.env.POCKETBASE_BIN || 'pocketbase', [
    'serve', '--http', '127.0.0.1:8091', '--dir', join(dir, 'db'), '--hooksWatch=false',
    '--publicDir', join(root, 'pb_public'), '--hooksDir', join(root, 'pb_hooks'), '--migrationsDir', migrationDir,
  ], { cwd: root, env: { PATH: process.env.PATH, APP_URL: origin, MEDIA_DIR: join(dir, 'media') } });
  let output = '';
  const collect = (chunk) => { output = (output + chunk.toString()).slice(-8000); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const exited = new Promise((done) => {
    child.once('error', (error) => { collect(error.message); done(); });
    child.once('exit', done);
  });
  const stop = async () => {
    child.kill();
    await exited;
  };
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      assert.equal(child.exitCode, null, output);
      if (output.includes('Server started at')) {
        await request('/api/health');
        return stop;
      }
      await Promise.race([exited, delay(50)]);
    }
    assert.fail(`PocketBase не запустился.\n${output}`);
  } catch (error) {
    await stop();
    throw error;
  }
}

async function seed() {
  async function user(name, invite) {
    const email = `${name}@example.invalid`;
    await create('users', null, { email, name, password, passwordConfirm: password, invite });
    return (await (await request('/api/collections/users/auth-with-password', null, {
      method: 'POST', body: { identity: email, password },
    })).json());
  }
  const admin = await user('admin');
  assert.equal(admin.record.role, 'admin');
  const { code } = await create('invites', admin, { code: randomUUID().toUpperCase(), max_uses: 5 });
  const owner = await user('owner', code);
  const member = await user('member', code);
  const outsider = await user('outsider', code);
  const suspended = await user('suspended', code);
  const expired = await user('expired', code);
  owner.record = await (await update(owner.record, owner, formWithPhotos({ emailVisibility: 'true' }, 'avatar'))).json();

  const section = await create('sections', owner, { owner: owner.record.id, name: 'Личный раздел' });
  const subsection = await create('sections', owner, formWithPhotos({ owner: owner.record.id, parent: section.id, name: 'Личный подраздел' }, 'photo', 'photo_round'));
  const privateNeed = await create('needs', owner, formWithPhotos({ owner: owner.record.id, section: subsection.id, title: 'Личная нужда', description: 'Личное описание' }, 'photo', 'photo_round'));
  const sharedNeed = await create('needs', owner, formWithPhotos({ owner: owner.record.id, section: subsection.id, title: 'Общая нужда', description: 'Общее описание', last_prayed_at: today }, 'photo', 'photo_round'));
  const prayer = await create('prayers', owner, { owner: owner.record.id, need: sharedNeed.id, date: today, text: 'Личная запись молитвы' });
  const day = await create('prayer_days', owner, { user: owner.record.id, date: today });

  async function group(auth, name) {
    const { id } = await (await route('groups', auth, { name })).json();
    return (await (await request(`${records('groups')}/${id}`, auth)).json());
  }
  const first = await group(owner, 'Первая группа');
  const second = await group(outsider, 'Вторая группа');
  for (const reader of [member, suspended, expired]) await route(`join/${first.invite_code}`, reader);
  await route(`join/${second.invite_code}`, member);
  const share = await create('group_needs', owner, { group: first.id, need: sharedNeed.id });
  const membership = (await list('group_members', owner, { filter: `user = "${member.record.id}"` }))[0];
  const memberSection = await create('sections', member, { owner: member.record.id, name: 'Раздел участника' });
  const groupPrayer = await create('group_praying', member, { group_need: share.id, user: member.record.id, date: today });
  const groupDay = (await list('group_days', owner))[0];
  const limited = [];
  for (const [auth, change] of [[suspended, { action: 'suspend' }], [expired, { action: 'set', date: '2000-01-01' }]]) {
    const section = await create('sections', auth, { owner: auth.record.id, name: 'Существующий раздел' });
    await route('admin/access', admin, { user: auth.record.id, ...change });
    limited.push({ auth, section });
  }

  return { admin, owner, member, outsider, limited, section, subsection, privateNeed, sharedNeed, prayer, day, first, second, share, membership, memberSection, groupPrayer, groupDay };
}

async function realtime(auth, subscriptions, t, status = 204) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]);
  const stream = await request('/api/realtime', null, { signal });
  const events = [];
  let streamError;
  const done = (async () => {
    let buffer = '';
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const data = buffer.slice(0, end).split('\n').find((line) => line.startsWith('data:'));
        if (data) events.push(JSON.parse(data.slice(5)));
        buffer = buffer.slice(end + 2);
      }
    }
  })().catch((error) => {
    if (!controller.signal.aborted) streamError = error;
  });
  t.after(async () => { controller.abort(); await done; assert.ifError(streamError); });
  await until(() => events[0]?.clientId);
  await request('/api/realtime', auth, { method: 'POST', body: { clientId: events[0].clientId, subscriptions }, status });
  return events;
}

async function until(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await delay(25);
  }
  assert.fail('Не получено ожидаемое событие живого обновления');
}

async function checkAccess(t, f) {
  const { admin, owner, member, outsider, limited, section, subsection, privateNeed, sharedNeed, prayer, day, first, second, share, membership, memberSection, groupPrayer, groupDay } = f;
  const firstGroup = [first, membership, share, groupPrayer, groupDay];

  await t.test('гость: списки, прямое чтение и фотографии', async () => {
    for (const record of [privateNeed, sharedNeed, admin.record, owner.record, prayer, day, subsection, ...firstGroup]) {
      assert.equal((await list(record.collectionName)).length, 0, record.collectionName);
      await request(`${records(record.collectionName)}/${record.id}`, null, { status: 404 });
    }
    await request('/api/files/token', null, { method: 'POST', status: 401 });
    await request(`/api/molitva/join/${first.invite_code}`, null, { status: 401 });
    for (const need of [privateNeed, sharedNeed]) {
      await photo(need, 'photo', '', '', 404);
      await photo(need, 'photo', 'invalid', '120x120', 404);
      await photo(need, 'photo_round', '', '', 404);
    }
    await photo(owner.record, 'avatar', '', '', 404);
    await photo(subsection, 'photo', '', '', 404);
  });

  await t.test('владелец: дневник, исходники и миниатюры', async () => {
    assert.equal((await view(privateNeed, owner)).description, privateNeed.description);
    assert.equal((await view(privateNeed, owner, { expand: 'section,owner,prayers_via_need' })).expand.section.id, subsection.id);
    assert.equal((await view(prayer, owner)).text, prayer.text);
    assert.equal((await view(day, owner)).date, today);
    assert.equal((await view(owner.record, owner)).email, owner.record.email);
    const token = await fileToken(owner);
    await photo(privateNeed, 'photo', token);
    await photo(privateNeed, 'photo', token, '120x120');
    await photo(privateNeed, 'photo_round', token);
    await photo(subsection, 'photo', token);
    await photo(subsection, 'photo_round', token);
    await photo(owner.record, 'avatar', token);
  });

  await t.test('посторонний и администратор приложения: личные и групповые записи закрыты', async () => {
    for (const auth of [outsider, admin]) {
      for (const record of [privateNeed, sharedNeed, owner.record, section, subsection, prayer, day, ...firstGroup]) await hidden(record, auth);
      const token = await fileToken(auth);
      await photo(privateNeed, 'photo', token, '', 404);
      await photo(privateNeed, 'photo_round', token, '', 404);
      await photo(sharedNeed, 'photo', token, '120x120', 404);
      await photo(owner.record, 'avatar', token, '', 404);
    }
    await request('/api/molitva/admin/users', outsider, { status: 403 });
    const adminUsers = await (await request('/api/molitva/admin/users', admin)).json();
    assert.ok(adminUsers.users.some((u) => u.id === owner.record.id));
    await request(`/api/molitva/admin/users/${owner.record.id}/avatar`, admin);
  });

  await t.test('участник: общая нужда, разрешённые поля, группа и молитвы группы', async () => {
    for (const record of [privateNeed, section, subsection, prayer, day, admin.record]) await hidden(record, member);
    for (const record of [...firstGroup, second]) assert.equal((await view(record, member)).id, record.id);
    assert.equal((await view(first, owner)).invite_code, first.invite_code);
    assert.equal(Object.hasOwn(await view(first, member), 'invite_code'), false);
    const need = await view(sharedNeed, member, { expand: 'section,owner,prayers_via_need' });
    assert.equal(need.title, sharedNeed.title);
    assert.equal(need.description, sharedNeed.description);
    for (const key of ['section', 'photo_crop', 'photo_size', 'last_prayed_at', 'answer_note']) assert.equal(Object.hasOwn(need, key), false, key);
    assert.equal(need.expand?.section, undefined);
    assert.equal(need.expand?.prayers_via_need, undefined);
    const profile = await view(owner.record, member);
    for (const user of [profile, need.expand.owner]) {
      assert.equal(user.name, owner.record.name);
      assert.equal(user.avatar, owner.record.avatar);
      for (const key of ['email', 'emailVisibility', 'role', 'access_until', 'suspended']) assert.equal(Object.hasOwn(user, key), false, key);
    }
    for (const [name, query] of [['users', { filter: 'email != ""' }], ['needs', { sort: 'answer_note' }], ['groups', { sort: 'invite_code' }]]) {
      await request(`${records(name)}?${new URLSearchParams(query)}`, member, { status: 400 });
    }
    const token = await fileToken(member);
    await photo(sharedNeed, 'photo', token);
    await photo(sharedNeed, 'photo', token, '120x120');
    await photo(sharedNeed, 'photo_round', token);
    await photo(owner.record, 'avatar', token);
    await photo(privateNeed, 'photo', token, '', 404);
    await photo(subsection, 'photo', token, '', 404);
    await update(sharedNeed, member, { title: 'Чужое изменение' }, 404);
    await update(owner.record, member, { name: 'Чужое изменение' }, 404);
    await remove(share, member, 404);
    assert.equal((await view(groupPrayer, member)).date, today);
    assert.equal((await view(groupDay, member)).group, first.id);
    assert.equal((await list('prayer_days', member)).length, 0);
    assert.equal((await list('group_days', member, { filter: `group = "${second.id}"` })).length, 0);
    assert.equal((await list('sections', member, { filter: 'name != ""', sort: 'name' }))[0].id, memberSection.id);
    for (const query of [{ filter: 'owner.name != ""' }, { sort: 'owner.name' }]) {
      await request(`${records('sections')}?${new URLSearchParams(query)}`, member, { status: 400 });
    }
  });

  await t.test('истёкший и приостановленный доступ: разрешённое чтение с запретом записи', async () => {
    for (const { auth, section } of limited) {
      assert.equal((await view(auth.record, auth)).id, auth.record.id);
      assert.equal((await view(section, auth)).name, section.name);
      assert.equal((await view(sharedNeed, auth)).id, sharedNeed.id);
      assert.equal((await view(first, auth)).id, first.id);
      await hidden(privateNeed, auth);
      await photo(sharedNeed, 'photo', await fileToken(auth));
      await update(auth.record, auth, { name: 'Другое имя' }, 403);
      await update(section, auth, { name: 'Другой раздел' }, 403);
      await request(records('sections'), auth, { method: 'POST', body: { owner: auth.record.id, name: 'Раздел' }, status: 403 });
      await request(records('group_praying'), auth, { method: 'POST', body: { group_need: share.id, user: auth.record.id, date: today }, status: 403 });
      await route('groups', auth, { name: 'Новая группа' }, 403);
    }
  });

  await t.test('живые обновления: личные данные владельцу, общая нужда участнику', async (s) => {
    const subs = ['needs/*', `needs/${privateNeed.id}`, 'users/*', 'prayers/*'];
    const options = encodeURIComponent(JSON.stringify({ query: { filter: 'title != ""' } }));
    await realtime(member, [`needs/*?options=${options}`], s, 400);
    const [guestEvents, outsiderEvents, ownerEvents, memberEvents] = await Promise.all(
      [null, outsider, owner, member].map((auth) => realtime(auth, subs, s)),
    );
    await update(privateNeed, owner, { description: 'Новое личное описание' });
    await update(prayer, owner, { text: 'Новая личная запись' });
    await update(owner.record, owner, { name: 'Новое имя' });
    await update(sharedNeed, owner, { description: 'Новое общее описание' });
    await update(outsider.record, outsider, { name: 'Новое имя постороннего' });
    const received = (events, record) => events.find((event) => event.record?.id === record.id);
    await until(() => [privateNeed, sharedNeed, owner.record, prayer].every((r) => received(ownerEvents, r)) &&
      received(memberEvents, sharedNeed) && received(memberEvents, owner.record) && received(outsiderEvents, outsider.record));
    assert.equal(guestEvents.length, 1);
    assert.equal(outsiderEvents.length, 2);
    assert.equal(received(memberEvents, privateNeed), undefined);
    assert.equal(received(memberEvents, prayer), undefined);
    assert.equal(Object.hasOwn(received(memberEvents, owner.record).record, 'email'), false);
    assert.equal(Object.hasOwn(received(memberEvents, sharedNeed).record, 'section'), false);
  });

  await t.test('заметка об ответе, прекращение общего доступа и исключение', async () => {
    await update(sharedNeed, owner, { answered_at: today, answer_note: 'Заметка об ответе' });
    assert.equal(Object.hasOwn(await view(sharedNeed, member), 'answer_note'), false);
    await update(sharedNeed, owner, { answer_shared: true });
    assert.equal((await view(sharedNeed, member)).answer_note, 'Заметка об ответе');
    const token = await fileToken(member);
    await remove(share, owner);
    await hidden(sharedNeed, member);
    await photo(sharedNeed, 'photo', token, '120x120', 404);
    await photo(sharedNeed, 'photo_round', token, '', 404);
    const newShare = await create('group_needs', owner, { group: first.id, need: sharedNeed.id });
    assert.equal((await view(sharedNeed, member)).id, sharedNeed.id);
    await route(`groups/${first.id}/remove`, owner, { user: member.record.id });
    for (const record of [first, newShare, sharedNeed, owner.record]) await hidden(record, member);
    await photo(sharedNeed, 'photo', token, '', 404);
    await photo(owner.record, 'avatar', token, '', 404);
    assert.equal((await view(second, member)).id, second.id);
    assert.equal((await view(sharedNeed, owner)).id, sharedNeed.id);
  });

  await t.test('смена ссылки, передача группы и выход', async () => {
    const { invite_code: code } = await (await route(`groups/${first.id}/link`, owner)).json();
    assert.notEqual(code, first.invite_code);
    await request(`/api/molitva/join/${first.invite_code}`, member, { status: 404 });
    await request(`/api/molitva/join/${code}`, member);
    await route(`join/${code}`, member);
    await route(`groups/${first.id}/owner`, owner, { user: member.record.id });
    assert.equal((await view(first, member)).owner, member.record.id);
    assert.equal((await view(first, member)).invite_code, code);
    assert.equal(Object.hasOwn(await view(first, owner), 'invite_code'), false);
    await route(`groups/${first.id}/leave`, owner);
    await hidden(first, owner);
    await hidden(sharedNeed, member);
  });
}

for (const upgrade of [false, true]) {
  test(upgrade ? 'Обновление существующей тестовой базы' : 'Чистая тестовая база', async (t) => {
    const deploy = await readFile(join(root, 'deploy', 'install.sh'), 'utf8');
    const required = deploy.match(/^PB_VERSION="([^"]+)"/m)[1];
    const actual = execFileSync(process.env.POCKETBASE_BIN || 'pocketbase', ['--version'], { encoding: 'utf8' }).trim();
    assert.equal(actual, `pocketbase version ${required}`);
    const dir = await mkdtemp(join(tmpdir(), 'molitva-access-'));
    let stop;
    t.after(async () => {
      if (stop) await stop();
      await rm(dir, { recursive: true, force: true });
    });
    const legacy = join(dir, 'legacy');
    if (upgrade) await cp(migrations, legacy, { recursive: true, filter: (path) => path === migrations || basename(path) <= previousMigration });
    stop = await start(dir, upgrade ? legacy : migrations);
    const fixture = await seed();
    if (upgrade) {
      // Те же записи, снимки, участники и идентификаторы после миграции.
      await stop();
      stop = await start(dir, migrations);
    }
    await checkAccess(t, fixture);
  });
}
