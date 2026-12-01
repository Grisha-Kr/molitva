/// <reference path="../pb_data/types.d.ts" />

// Регистрация: первый пользователь становится администратором,
// все следующие регистрируются только по коду приглашения.
onRecordCreateRequest((e) => {
  if (e.hasSuperuserAuth()) {
    e.next();
    return;
  }

  const total = $app.countRecords("users");
  let invite = null;

  if (total > 0) {
    const body = e.requestInfo().body || {};
    const code = String(body["invite"] || "").trim().toUpperCase();
    if (!code) {
      throw new BadRequestError("Для регистрации нужен код приглашения.");
    }
    try {
      invite = $app.findFirstRecordByData("invites", "code", code);
    } catch (_) {
      invite = null;
    }
    if (!invite) {
      throw new BadRequestError("Такого кода приглашения нет. Проверьте, что он введён без ошибок.");
    }
    const max = invite.getInt("max_uses");
    if (max > 0 && invite.getInt("uses") >= max) {
      throw new BadRequestError("Это приглашение уже использовано.");
    }
    const expires = invite.getString("expires");
    if (expires && expires < new Date().toISOString().slice(0, 10)) {
      throw new BadRequestError("Срок действия приглашения истёк.");
    }
    e.record.set("role", "user");
    // срок доступа задаёт приглашение, а не сам пользователь (правки 2.5)
    e.record.set("access_until", require(`${__hooks}/access_lib.js`).untilFor(invite.getString("access_period")));
  } else {
    e.record.set("role", "admin");
    e.record.set("access_until", "");
  }
  e.record.set("suspended", false);
  if (!e.record.getString("verse_period")) e.record.set("verse_period", "daily");
  if (!e.record.getString("theme")) e.record.set("theme", "auto");

  e.next();

  if (invite) {
    invite.set("uses", invite.getInt("uses") + 1);
    invite.set("used_by", invite.getStringSlice("used_by").concat([e.record.id]));
    $app.save(invite);
  }
}, "users");

// Каждый новый пользователь сразу получает первый стих в «Моих стихах».
onRecordAfterCreateSuccess((e) => {
  e.next();
  try {
    require(`${__hooks}/lib.js`).addDefaultVerse(e.record.id);
  } catch (err) {
    $app.logger().error("Не удалось добавить стих по умолчанию", "user", e.record.id, "error", String(err));
  }
}, "users");

// Кто создал приглашение, записывает сервер.
onRecordCreateRequest((e) => {
  if (e.auth) e.record.set("created_by", e.auth.id);
  e.record.set("uses", 0);
  e.record.set("used_by", []);
  e.next();
}, "invites");

// Разделы: глубина не больше двух (раздел на главной и подраздел внутри него).
// Фото подраздела: размер считает сервер, он входит в лимит места.
onRecordCreateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e); if (!e.hasSuperuserAuth() && e.auth) require(`${__hooks}/lib.js`).checkSection(e); e.next(); }, "sections");
onRecordUpdateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e); if (!e.hasSuperuserAuth() && e.auth) require(`${__hooks}/lib.js`).checkSection(e); e.next(); }, "sections");

// Удалить можно только пустой раздел: без подразделов и нужд.
onRecordDeleteRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  if (!e.hasSuperuserAuth()) {
    const subs = $app.countRecords("sections", $dbx.hashExp({ parent: e.record.id }));
    const needs = $app.countRecords("needs", $dbx.hashExp({ section: e.record.id }));
    if (subs || needs) {
      throw new BadRequestError("Удалить можно только пустой раздел. Сначала перенесите или удалите нужды и подразделы.");
    }
  }
  e.next();
}, "sections");

// Стихов не больше 7 у одного пользователя.
onRecordCreateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  if (!e.hasSuperuserAuth() && e.auth) {
    if ($app.countRecords("verses", $dbx.hashExp({ owner: e.auth.id })) >= 7) {
      throw new BadRequestError("Можно вписать не больше 7 стихов. Удалите или измените один из старых.");
    }
  }
  e.next();
}, "verses");

// Фото нужды (исходник и круглый вариант): размер считает сервер, общий объём фото на пользователя ограничен.
// «Поделиться ответом с группой» возможно только у отвеченной нужды: снятие «Отвечено» сбрасывает настройку.
onRecordCreateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  if (!e.hasSuperuserAuth() && e.auth) require(`${__hooks}/lib.js`).recordPhoto(e, "needs");
  if (!e.record.getString("answered_at")) e.record.set("answer_shared", false);
  e.next();
}, "needs");
onRecordUpdateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  if (!e.hasSuperuserAuth() && e.auth) require(`${__hooks}/lib.js`).recordPhoto(e, "needs");
  if (!e.record.getString("answered_at")) e.record.set("answer_shared", false);
  e.next();
}, "needs");

// Для каждого скачивания фото должны заново проверяться права, включая членство в группе.
onFileDownloadRequest((e) => {
  if (e.fileField.protected) e.requestEvent.response.header().set("Cache-Control", "private, no-store");
  e.next();
}, "needs", "sections", "users");

// Отметки дней: только за сегодня, вчера и позавчера.
onRecordCreateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e); if (!e.hasSuperuserAuth()) require(`${__hooks}/lib.js`).checkDayDate(e.record.getString("date")); e.next(); }, "prayer_days");
onRecordDeleteRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e); if (!e.hasSuperuserAuth()) require(`${__hooks}/lib.js`).checkDayDate(e.record.getString("date")); e.next(); }, "prayer_days");

/* ---------- Материалы (правки 2.3) ---------- */
// Материалы ведёт суперпользователь в панели /_/ (правила коллекции закрыты для обычного API).
// Проверка работает и для панели: опубликованный материал должен быть готов к показу.
onRecordCreateRequest((e) => { require(`${__hooks}/lib.js`).checkMaterial(e); e.next(); }, "materials");
onRecordUpdateRequest((e) => {
  const lib = require(`${__hooks}/lib.js`);
  lib.checkMaterial(e);
  // вид поменяли (например, с аудио на текст или с PDF на видео): прежний файл больше не подходит
  // и не должен лежать на диске впустую
  const orig = e.record.original();
  const was = orig.getString("media");
  const kind = e.record.getString("kind");
  const rules = lib.MEDIA[kind];
  if (was && !(rules && rules.ext.indexOf(was.split(".").pop().toLowerCase()) >= 0)) {
    e.record.set("media", "");
    e.record.set("media_size", 0);
  }
  if (!e.record.getString("media") || kind !== "pdf") e.record.set("pages", 0);
  // обложку поменяли или убрали в панели: она больше не «из первой страницы PDF», и замена файла её не тронет
  if (e.record.getUnsavedFiles("cover").length || e.record.getString("cover") !== orig.getString("cover")) e.record.set("cover_auto", false);
  e.next();
  if (was && !e.record.getString("media")) lib.deleteMedia(was);
}, "materials");

// Своя отметка о материале: закреплено, в архиве, когда открыл, где остановился.
// Переносить отметку на другой материал или на другого человека нельзя.
onRecordUpdateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  if (!e.hasSuperuserAuth()) require(`${__hooks}/lib.js`).checkMaterialMark(e);
  e.next();
}, "material_marks");

// Материал удалили: его файл аудио или видео убирается из папки материалов.
onRecordAfterDeleteSuccess((e) => {
  e.next();
  try { require(`${__hooks}/lib.js`).deleteMedia(e.record.getString("media")); }
  catch (err) { $app.logger().error("Не удалось удалить файл материала", "material", e.record.id, "error", String(err)); }
}, "materials");

// Ссылка на файл аудио или видео: живёт 2 часа и работает только вместе с кукой,
// которую этот же ответ ставит вошедшему человеку (см. setMediaCookie в lib.js).
routerAdd("GET", "/api/molitva/materials/{id}/media-link", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  require(`${__hooks}/access_lib.js`).requireMaterials(e.auth.id);
  const m = lib.visibleMaterial(e.auth.id, e.request.pathValue("id"));
  if (!m.getString("media")) throw new NotFoundError("У этого материала ещё нет файла.");
  // size нужен читалке PDF: она просит файл кусками и должна знать его длину заранее
  return e.json(200, { url: lib.mediaLink(e, m.id, e.auth.id), ttl: lib.MEDIA_TTL, size: m.getInt("media_size"), kind: m.getString("kind") });
}, $apis.requireAuth("users"));

// Отдача файла. Вход проверяется двумя способами сразу: подписанный ключ в адресе и кука.
// Файл отдаётся из папки вне pb_data, с поддержкой перемотки (Range), без кэширования и без скачивания.
routerAdd("GET", "/api/molitva/media/{id}", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  const id = e.request.pathValue("id");
  const userId = lib.mediaUser(e, id);
  require(`${__hooks}/access_lib.js`).requireMaterials(userId); // ссылку выдали раньше, а доступ с тех пор закрылся
  const m = lib.visibleMaterial(userId, id);
  const name = m.getString("media");
  if (!name) throw new NotFoundError("У этого материала ещё нет файла.");
  e.response.header().set("Cache-Control", "private, no-store");
  e.response.header().set("Content-Disposition", "inline");
  e.response.header().set("X-Content-Type-Options", "nosniff");
  // PDF (правки 2.7): только кусками для читалки приложения. Открыть адрес во вкладке или скачать целиком нельзя.
  if (m.getString("kind") === "pdf") {
    lib.refuseAsPage(e);
    const range = lib.parseRange(e.request.header.get("Range"), lib.fileSize(lib.mediaPath(name)));
    if (!range) throw new BadRequestError("PDF открывается только в приложении, на вкладке «Материалы».");
    if (range.len > lib.MAX_SPAN) throw new BadRequestError("Слишком большой кусок файла за один раз.");
    e.response.header().set("Content-Type", "application/octet-stream");
    return lib.serveRange(e, lib.mediaDir(), name, range);
  }
  return e.fileFS($os.dirFS(lib.mediaDir()), name);
});

// Загрузка файла аудио или видео: только администратор приложения.
// Файл идёт через сервер потоком в папку материалов, память не расходуется.
routerAdd("POST", "/api/molitva/materials/{id}/media", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  lib.requireAdmin(e);
  let m = null;
  try { m = $app.findRecordById("materials", e.request.pathValue("id")); } catch (_) {}
  if (!m) throw new NotFoundError("Материал не найден.");
  const kind = m.getString("kind");
  const rules = lib.MEDIA[kind];
  if (!rules) throw new BadRequestError("Файл можно загрузить только к материалу вида audio, video или pdf.");

  const files = e.findUploadedFiles("file");
  if (!files.length) throw new BadRequestError("Файл не выбран.");
  const file = files[0];
  const ext = String(file.originalName || "").split(".").pop().toLowerCase();
  if (rules.ext.indexOf(ext) < 0) throw new BadRequestError(`${rules.ru}: подходит ${rules.about}. Файл .${ext || "?"} не подходит.`);
  if (file.size > rules.max) throw new BadRequestError(`${rules.ru}: файл больше, чем можно (${rules.about}).`);
  const free = lib.freeBytes(), min = lib.minFreeBytes();
  if (free - file.size < min) {
    const gb = (x) => (x / (1024 * 1024 * 1024)).toFixed(1).replace(".", ",");
    throw new BadRequestError(`На диске сервера мало места: свободно ${gb(free)} ГБ, а нужно оставить не меньше ${gb(min)} ГБ. Удалите ненужные материалы или попросите увеличить диск.`);
  }

  const old = m.getString("media");
  const name = lib.mediaName(m.id, ext);
  const fs = lib.mediaFs();
  try { fs.uploadFile(file, name); } finally { fs.close(); }

  let size = file.size;
  if (kind === "pdf") {
    // по содержимому, а не по имени: картинка или текст под именем .pdf не пройдёт
    if (!lib.looksLikePdf(lib.mediaPath(name))) {
      lib.deleteMedia(name);
      throw new BadRequestError("Это не PDF: у файла расширение .pdf, но внутри другое содержимое. Сохраните документ как PDF и загрузите снова.");
    }
    // пересборка для быстрого открытия по кускам (если на сервере есть qpdf); не получилось, файл остаётся как был
    lib.optimizePdf(lib.mediaPath(name));
    size = lib.fileSize(lib.mediaPath(name)) || size;
    m.set("pages", 0); // страницы нового файла посчитает приложение администратора (маршрут pdf-info)
  }

  const dur = parseInt((e.requestInfo().body || {}).duration, 10);
  m.set("media", name);
  m.set("media_size", size);
  if (!m.getInt("duration") && dur > 0) m.set("duration", dur);
  try { $app.save(m); } catch (err) { lib.deleteMedia(name); throw err; }
  lib.deleteMedia(old); // прежний файл больше не нужен

  return e.json(200, { media: name, size, duration: m.getInt("duration") });
}, $apis.requireAuth("users"), $apis.bodyLimit(1100 * 1024 * 1024));

// Число страниц PDF и обложка из первой страницы. Их после загрузки файла считает приложение администратора
// (оно всё равно умеет рисовать PDF) и присылает сюда. Обложка ставится, только если у материала её нет
// или прежняя тоже сделана из первой страницы (cover_auto): загруженную вручную сервер не трогает.
routerAdd("POST", "/api/molitva/materials/{id}/pdf-info", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  lib.requireAdmin(e);
  let m = null;
  try { m = $app.findRecordById("materials", e.request.pathValue("id")); } catch (_) {}
  if (!m) throw new NotFoundError("Материал не найден.");
  if (m.getString("kind") !== "pdf" || !m.getString("media")) throw new BadRequestError("У этого материала нет файла PDF.");
  const pages = parseInt((e.requestInfo().body || {}).pages, 10);
  if (!(pages >= 1 && pages <= 100000)) throw new BadRequestError("Число страниц не определилось.");
  m.set("pages", pages);
  let files = [];
  try { files = e.findUploadedFiles("cover") || []; } catch (_) { files = []; }
  if (files.length && (!m.getString("cover") || m.getBool("cover_auto"))) {
    m.set("cover", files[0]);
    m.set("cover_auto", true);
  }
  try { $app.save(m); }
  catch (err) { if (/cover/.test(String(err))) throw new BadRequestError("Обложка не сохранилась: нужна картинка JPEG до 5 МБ."); throw err; }
  return e.json(200, { pages, cover: m.getString("cover"), cover_auto: m.getBool("cover_auto") });
}, $apis.requireAuth("users"), $apis.bodyLimit(8 * 1024 * 1024));

// Убрать файл у материала (только администратор). У опубликованного материала сначала снимают публикацию.
routerAdd("DELETE", "/api/molitva/materials/{id}/media", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  lib.requireAdmin(e);
  let m = null;
  try { m = $app.findRecordById("materials", e.request.pathValue("id")); } catch (_) {}
  if (!m) throw new NotFoundError("Материал не найден.");
  if (m.getBool("published")) throw new BadRequestError("Материал опубликован. Сначала снимите публикацию в панели, потом убирайте файл.");
  const name = m.getString("media");
  m.set("media", "");
  m.set("media_size", 0);
  m.set("pages", 0);
  $app.save(m);
  lib.deleteMedia(name);
  return e.json(200, { ok: true });
}, $apis.requireAuth("users"));

// Сколько места занимают материалы и сколько свободно на диске (для формы загрузки).
routerAdd("GET", "/api/molitva/media-usage", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  lib.requireAdmin(e);
  const sum = new DynamicModel({ total: 0, count: 0 });
  $app.db().select("COALESCE(SUM(media_size), 0) as total", "COUNT(*) as count").from("materials")
    .where($dbx.exp("media != ''")).one(sum);
  return e.json(200, { used: sum.total, count: sum.count, free: lib.freeBytes(), min: lib.minFreeBytes(), dir: lib.mediaDir() });
}, $apis.requireAuth("users"));

// Настройки из окружения:
// APP_URL — адрес приложения для ссылок в письмах ({APP_URL} в шаблонах), при каждом запуске пишется в настройки;
// BEHIND_PROXY=1 — приложение стоит за Caddy, настоящий IP посетителя берётся из X-Forwarded-For
// (по нему же считают ограничения частоты запросов).
onBootstrap((e) => {
  e.next();
  const s = $app.settings();
  let changed = false;
  const url = $os.getenv("APP_URL");
  if (url && s.meta.appURL !== url) {
    s.meta.appURL = url;
    changed = true;
  }
  if ($os.getenv("BEHIND_PROXY") === "1") {
    const h = s.trustedProxy.headers || [];
    if (h.length !== 1 || h[0] !== "X-Forwarded-For") {
      s.trustedProxy.headers = ["X-Forwarded-For"];
      changed = true;
    }
  }
  if (changed) $app.save(s);

  // папка для файлов материалов (вне pb_data, поэтому в ежедневную копию они не попадают)
  // и ключ для подписи ссылок на них
  try {
    const lib = require(`${__hooks}/lib.js`);
    $os.mkdirAll(lib.mediaDir(), 0o750);
    lib.mediaKey();
  } catch (err) {
    $app.logger().error("Не удалось подготовить папку материалов", "error", String(err));
  }
});

/* ---------- Письма (правки 2.2) ---------- */
// Шаблоны писем записаны миграцией 1774000000_v22.js. Перед отправкой хук подставляет имя и срок ссылки
// и меняет обёртку письма. Настройки почты (SMTP, отправитель) хуки не трогают.
onMailerRecordPasswordResetSend((e) => { require(`${__hooks}/lib.js`).mailPolish(e, "reset"); e.next(); }, "users");
onMailerRecordVerificationSend((e) => { require(`${__hooks}/lib.js`).mailPolish(e, "verify"); e.next(); }, "users");
onMailerRecordEmailChangeSend((e) => { require(`${__hooks}/lib.js`).mailPolish(e, "change"); e.next(); }, "users");
onMailerRecordOTPSend((e) => { require(`${__hooks}/lib.js`).mailPolish(e, "otp"); e.next(); }, "users");
onMailerRecordAuthAlertSend((e) => { require(`${__hooks}/lib.js`).mailPolish(e, "alert"); e.next(); }, "users");

// Не больше 5 писем в сутки на одну почту (сверх того 3 запроса в час с одного адреса в интернете, см. миграцию).
// Сверх лимита ответ тот же (204), что и при отправке: по нему не узнать, зарегистрирована ли почта.
onRecordRequestPasswordResetRequest((e) => {
  if (!e.hasSuperuserAuth() && !require(`${__hooks}/lib.js`).mailAllowed(e.record, "reset")) return e.noContent(204);
  e.next();
}, "users");
onRecordRequestVerificationRequest((e) => {
  if (!e.hasSuperuserAuth() && !e.record.verified() && !require(`${__hooks}/lib.js`).mailAllowed(e.record, "verify")) return e.noContent(204);
  e.next();
}, "users");
// Смены почты в приложении пока нет: запрос не принимается, чтобы через прямой запрос к API
// никто не отправил письмо с ящика приложения на чужой адрес. Почту пользователя может сменить администратор в панели /_/.
onRecordRequestEmailChangeRequest((e) => {
  if (!e.hasSuperuserAuth()) throw new BadRequestError("Смена почты в приложении пока не поддерживается. Напишите администратору.");
  e.next();
}, "users");

// Сведения для экрана входа и политики конфиденциальности.
routerAdd("GET", "/api/molitva/setup", (e) => {
  return e.json(200, {
    firstRun: $app.countRecords("users") === 0,
    owner: $os.getenv("OWNER_NAME") || "",
    contact: $os.getenv("CONTACT_EMAIL") || "",
  });
});

// Сколько места заняли фото пользователя (нужды и подразделы).
routerAdd("GET", "/api/molitva/usage", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  return e.json(200, { used: lib.usedBytes(e.auth.id, "", ""), quota: lib.quotaBytes() });
}, $apis.requireAuth());


/* ---------- Группы (этап 2) ---------- */

// Что видят другие участники групп. Сервер убирает лишние поля из каждого ответа:
// списков, одиночных записей и живых обновлений (realtime).
// Чужая нужда: без раздела владельца, без даты его последней молитвы и параметров обрезки;
// заметка «как Бог ответил» только если владелец включил «Поделиться ответом с группой».
onRecordEnrich((e) => {
  const auth = e.requestInfo.auth;
  const su = auth && auth.isSuperuser();
  if (!su && (!auth || auth.id !== e.record.getString("owner"))) {
    e.record.hide("section", "last_prayed_at", "photo_crop", "photo_size");
    if (!e.record.getBool("answer_shared") || !e.record.getString("answered_at")) e.record.hide("answer_note");
  }
  e.next();
}, "needs");

// Другой пользователь: только имя и фото профиля. Почту и срок доступа видит лишь сам человек и суперпользователь.
onRecordEnrich((e) => {
  const auth = e.requestInfo.auth;
  if (!(auth && (auth.isSuperuser() || auth.id === e.record.id))) {
    e.record.hide("email", "emailVisibility", "verified", "role", "verse_period", "theme", "created", "updated", "access_until", "suspended");
  }
  e.next();
}, "users");

// Код ссылки-приглашения видит только создатель группы.
onRecordEnrich((e) => {
  const auth = e.requestInfo.auth;
  if (!(auth && (auth.isSuperuser() || auth.id === e.record.getString("owner")))) e.record.hide("invite_code");
  e.next();
}, "groups");

// Фильтры и сортировка в общих коллекциях: только безопасные поля (см. checkQuery в lib.js).
onRecordsListRequest((e) => { require(`${__hooks}/lib.js`).checkQuery(e); e.next(); },
  "needs", "users", "groups", "group_members", "group_needs", "group_praying", "group_days",
  "materials", "material_marks");

// В личных списках можно искать по полям своих записей. Поиск по связям может
// обратиться к чужим записям вне правил их просмотра.
onRecordsListRequest((e) => { require(`${__hooks}/lib.js`).checkQuery(e, { allowTopLevelFields: true }); e.next(); },
  "sections", "prayers", "prayer_days", "verses", "invites");

// Приложение подписывается без параметров. Фильтры подписок могли бы раскрыть скрытые поля.
onRealtimeSubscribeRequest((e) => {
  if (!e.hasSuperuserAuth()) {
    for (const sub of e.subscriptions) {
      if (String(sub).includes("?")) throw new BadRequestError("Такая подписка не поддерживается.");
    }
  }
  e.next();
});

// Переименовать группу: создатель меняет через обычный API только название.
// Создатель, код ссылки и участники меняются только маршрутами ниже.
onRecordUpdateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  if (!e.hasSuperuserAuth()) {
    const o = e.record.original();
    e.record.set("owner", o.getString("owner"));
    e.record.set("invite_code", o.getString("invite_code"));
    const name = e.record.getString("name").trim();
    if (!name) throw new BadRequestError("Введите название группы.");
    e.record.set("name", name);
  }
  e.next();
}, "groups");

// Поделиться нуждой: только своей (проверяет правило) и только в группу, где вы участник.
onRecordCreateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  if (!e.hasSuperuserAuth()) {
    const lib = require(`${__hooks}/lib.js`);
    const groupId = e.record.getString("group");
    lib.memberGroup($app, groupId, e.auth.id);
    if ($app.countRecords("group_needs", $dbx.hashExp({ group: groupId, need: e.record.getString("need") })) > 0) {
      throw new BadRequestError("Эта нужда уже есть в группе.");
    }
    e.record.set("added_by", e.auth.id);
  }
  e.next();
}, "group_needs");

// «Помолился» у общей нужды: только за сегодня, только участник группы, где лежит нужда, и не у отвеченной нужды.
// Группу и участника записывает сервер, он же ставит день молитвы в группе (group_days).
// Личный дневник (prayer_days, last_prayed_at у нужды) эта отметка не трогает.
onRecordCreateRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  const lib = require(`${__hooks}/lib.js`);
  if (!e.hasSuperuserAuth()) {
    const date = e.record.getString("date");
    lib.checkGroupDate(date);
    let gn = null;
    try { gn = $app.findRecordById("group_needs", e.record.getString("group_need")); } catch (_) {}
    if (!gn) throw new NotFoundError("Нужда уже убрана из группы.");
    lib.memberGroup($app, gn.getString("group"), e.auth.id);
    let need = null;
    try { need = $app.findRecordById("needs", gn.getString("need")); } catch (_) {}
    if (!need) throw new NotFoundError("Нужда уже удалена.");
    if (need.getString("answered_at")) throw new BadRequestError("На эту нужду уже есть ответ: отмечать молитву за неё больше не нужно.");
    if ($app.countRecords("group_praying", $dbx.hashExp({ group_need: gn.id, user: e.auth.id, date })) > 0) {
      throw new BadRequestError("Вы уже отметили эту нужду сегодня.");
    }
    e.record.set("group", gn.getString("group"));
    e.record.set("user", e.auth.id);
  }
  e.next();
  lib.markGroupDay($app, e.record.getString("group"), e.record.getString("user"), e.record.getString("date"));
}, "group_praying");

// Снять можно только свою отметку (правило) и только за сегодня. Последняя снятая отметка дня снимает и день в группе.
onRecordDeleteRequest((e) => { require(`${__hooks}/access_lib.js`).guard(e);
  const lib = require(`${__hooks}/lib.js`);
  if (!e.hasSuperuserAuth()) lib.checkGroupDate(e.record.getString("date"));
  e.next();
  lib.unmarkGroupDay($app, e.record.getString("group"), e.record.getString("user"), e.record.getString("date"));
}, "group_praying");

// Удаление аккаунта: группы, где человек создатель, переходят к другому участнику или удаляются.
onRecordDelete((e) => {
  require(`${__hooks}/lib.js`).handOverGroups(e.app, e.record.id);
  e.next();
}, "users");

const GROUP_AUTH = $apis.requireAuth("users");
// Маршруты, которые что-то меняют, без доступа закрыты (guard из access_lib.js): создать группу, вступить,
// новая ссылка, исключить. Передать роль создателя и выйти из группы можно всегда.

// Создать группу: создатель сразу становится участником.
routerAdd("POST", "/api/molitva/groups", (e) => {
  require(`${__hooks}/access_lib.js`).guard(e);
  const lib = require(`${__hooks}/lib.js`);
  const name = String((e.requestInfo().body || {}).name || "").trim();
  if (!name) throw new BadRequestError("Введите название группы.");
  if (name.length > 100) throw new BadRequestError("Название группы слишком длинное: не больше 100 символов.");
  lib.checkGroupLimit($app, e.auth.id);
  let id = "";
  $app.runInTransaction((tx) => {
    const g = new Record(tx.findCollectionByNameOrId("groups"));
    g.set("name", name);
    g.set("owner", e.auth.id);
    g.set("invite_code", lib.newGroupCode(tx));
    tx.save(g);
    lib.addMember(tx, g.id, e.auth.id);
    id = g.id;
  });
  return e.json(200, { id });
}, GROUP_AUTH);

// Группа по коду из ссылки или из окна «Вступить по коду»: название, создатель, сколько участников.
// Код проверяет только сервер. Неудачные попытки считаются (защита от подбора, см. groupByCode в lib.js).
routerAdd("GET", "/api/molitva/join/{code}", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  const g = lib.groupByCode($app, e.request.pathValue("code"), e);
  let owner = "";
  try { owner = $app.findRecordById("users", g.getString("owner")).getString("name"); } catch (_) {}
  const members = $app.countRecords("group_members", $dbx.hashExp({ group: g.id }));
  return e.json(200, {
    id: g.id, name: g.getString("name"), owner, members,
    member: lib.isMember($app, g.id, e.auth.id),
    full: members >= lib.MAX_MEMBERS,
  });
}, GROUP_AUTH);
routerAdd("POST", "/api/molitva/join/{code}", (e) => {
  require(`${__hooks}/access_lib.js`).guard(e);
  const lib = require(`${__hooks}/lib.js`);
  const g = lib.groupByCode($app, e.request.pathValue("code"), e);
  $app.runInTransaction((tx) => lib.joinGroup(tx, g, e.auth));
  return e.json(200, { id: g.id });
}, GROUP_AUTH);

// Новая ссылка и новый код (8 символов): старые сразу перестают работать.
routerAdd("POST", "/api/molitva/groups/{id}/link", (e) => {
  require(`${__hooks}/access_lib.js`).guard(e);
  const lib = require(`${__hooks}/lib.js`);
  const g = lib.ownGroup($app, e.request.pathValue("id"), e.auth.id);
  g.set("invite_code", lib.newGroupCode($app));
  $app.save(g);
  return e.json(200, { invite_code: g.getString("invite_code") });
}, GROUP_AUTH);

// Передать роль создателя другому участнику.
// Без доступа открыт: создатель передаёт роль, чтобы потом выйти из группы.
routerAdd("POST", "/api/molitva/groups/{id}/owner", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  const g = lib.ownGroup($app, e.request.pathValue("id"), e.auth.id);
  const user = String((e.requestInfo().body || {}).user || "");
  if (!user || user === e.auth.id || !lib.isMember($app, g.id, user)) throw new BadRequestError("Выберите другого участника группы.");
  g.set("owner", user);
  $app.save(g);
  return e.json(200, { ok: true });
}, GROUP_AUTH);

// Исключить участника (только создатель).
routerAdd("POST", "/api/molitva/groups/{id}/remove", (e) => {
  require(`${__hooks}/access_lib.js`).guard(e);
  const lib = require(`${__hooks}/lib.js`);
  const g = lib.ownGroup($app, e.request.pathValue("id"), e.auth.id);
  const user = String((e.requestInfo().body || {}).user || "");
  if (!user || user === e.auth.id) throw new BadRequestError("Себя исключить нельзя: чтобы уйти, выберите «Выйти из группы».");
  if (!lib.isMember($app, g.id, user)) throw new BadRequestError("Этого человека уже нет в группе.");
  $app.runInTransaction((tx) => lib.removeMember(tx, g.id, user));
  return e.json(200, { ok: true });
}, GROUP_AUTH);

// Выйти из группы. Создатель сначала передаёт роль другому участнику; если участников больше нет, группа удаляется.
routerAdd("POST", "/api/molitva/groups/{id}/leave", (e) => {
  const lib = require(`${__hooks}/lib.js`);
  const g = lib.memberGroup($app, e.request.pathValue("id"), e.auth.id);
  if (g.getString("owner") === e.auth.id) {
    if ($app.countRecords("group_members", $dbx.hashExp({ group: g.id })) > 1) {
      throw new BadRequestError("Вы создатель группы. Сначала передайте эту роль другому участнику: «Участники» → «Сделать создателем».");
    }
    $app.delete(g);
    return e.json(200, { deleted: true });
  }
  $app.runInTransaction((tx) => lib.removeMember(tx, g.id, e.auth.id));
  return e.json(200, { deleted: false });
}, GROUP_AUTH);
