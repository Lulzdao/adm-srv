// ====== Ассистент ======
//
// Акты (заполняются вручную) и рассылки респондентам. Раздел видят все;
// «Настройки» — только администраторы (и проверяет это сервер, а не только
// меню).
//
// Здесь же — форма заявки на доступ сотрудника: она живёт на экране «Новая
// заявка» плиткой «Заявка на доступ», а её настройки (отделы и начальники,
// отдел ИТ, программы) — в Настройках → Заявка на доступ. Файлы раздела: этот —
// оболочка, заявка на доступ, настройки; app-acts.js — акты; app-tech.js — учёт
// техники; app-mailings.js — рассылки.
//
// Всё, что пришло из базы, — в разметку только через esc().

const ASSISTANT_VIEWS = [
  { id: "asst:acts", label: "Акты", icon: "receipt" },
  { id: "asst:tech", label: "Учёт техники", icon: "monitor" },
  { id: "asst:mail", label: "Рассылки", icon: "mail" },
];

let asstRefsCache = null;
async function asstRefs(force) {
  if (!asstRefsCache || force) asstRefsCache = await api("/assistant/refs");
  return asstRefsCache;
}

function renderAssistant(main, sub) {
  clearViewPoll();
  if (sub === "acts") return renderAsstActs(main);
  if (sub === "tech") return renderAsstTech(main);
  if (sub === "mail") return state.mailOpenId ? renderMailing(main, state.mailOpenId) : renderMailings(main);
}

// ---- Общие мелочи -----------------------------------------------------------

const asstPad = (n) => String(n).padStart(2, "0");
function asstToday() {
  const d = new Date();
  return `${d.getFullYear()}-${asstPad(d.getMonth() + 1)}-${asstPad(d.getDate())}`;
}
function asstRuDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  return m ? `${m[3]}.${m[2]}.${m[1]}` : (iso || "");
}

/** Скачать файл по адресу API: кука сессии та же, браузер сам сохранит файл. */
function asstDownload(path) {
  const a = document.createElement("a");
  a.href = "/api" + path;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function asstTopbar(title, actions = "") {
  return `<div class="topbar"><div class="topbar-title-row"><div class="topbar-title">${esc(title)}</div></div>
    <div class="as-top-actions">${actions}</div></div>`;
}

/**
 * Окно поверх экрана. Возвращает { el, close }. Закрывается крестиком,
 * клавишей Esc и щелчком мимо окна — но не щелчком внутри.
 */
function asstModal(title, bodyHtml, { wide = false } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "as-modal-back";
  wrap.innerHTML = `
    <div class="as-modal${wide ? " wide" : ""}" role="dialog" aria-modal="true">
      <div class="as-modal-head"><h3>${esc(title)}</h3><button class="icon-btn as-x" type="button" aria-label="Закрыть">${icon("x", 18)}</button></div>
      <div class="as-modal-body">${bodyHtml}</div>
    </div>`;
  document.body.appendChild(wrap);
  const close = () => { wrap.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  wrap.querySelector(".as-x").onclick = close;
  wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) close(); });
  const first = wrap.querySelector("input:not([type=checkbox]):not([type=file]), textarea");
  if (first) setTimeout(() => first.focus(), 30);
  return { el: wrap.querySelector(".as-modal"), close };
}

// ---- Заявка на доступ (экран «Новая заявка») --------------------------------

/**
 * Форма заявки на доступ сотрудника в контейнере box. Рисует экран «Новая
 * заявка», когда выбрана плитка «Заявка на доступ». onCancel — кнопка
 * «Отмена».
 */
async function renderAccessForm(box, { onCancel } = {}) {
  box.innerHTML = `<div class="spinner">Загрузка…</div>`;
  let refs;
  try { refs = await asstRefs(true); } catch (e) { box.innerHTML = `<div class="empty-state">${esc(e.message)}</div>`; return; }
  let type = "register";
  const needsAccess = () => ["register", "edit", "restore"].includes(type);

  box.innerHTML = `
    <div class="form-card">
      <div class="form-card-title">Что нужно сделать</div>
      <div class="form-card-sub">Заявка уйдёт в отдел ИТ; её статус и переписка — в «Мои заявки»</div>
      <div class="prio-row" id="acType" style="margin-bottom:0">
        ${refs.accessTypes.map((t) => `<button type="button" class="prio-chip${t.id === type ? " active" : ""}" data-t="${t.id}">${esc(t.short)}</button>`).join("")}
      </div>
    </div>
    <div class="form-card">
      <div class="form-card-title" style="margin-bottom:16px">Сотрудник</div>
      <div class="form-row">
        <div><div class="field-label">Фамилия *</div><input class="field-input" id="acLast" maxlength="60"></div>
        <div><div class="field-label">Имя *</div><input class="field-input" id="acFirst" maxlength="60"></div>
        <div><div class="field-label">Отчество</div><input class="field-input" id="acMiddle" maxlength="60"></div>
      </div>
      <div class="form-row">
        <div><div class="field-label">Должность <span id="acPostStar">*</span></div>
          <input class="field-input" id="acPost" list="acPosts" maxlength="150" placeholder="выберите или впишите">
          <datalist id="acPosts">${refs.posts.map((p) => `<option value="${esc(p)}">`).join("")}</datalist></div>
        <div><div class="field-label">Отдел *</div>
          <select class="field-select" id="acDept"${refs.depts.length ? "" : " disabled"}>
            <option value="">${refs.depts.length ? "— выберите отдел —" : "список отделов пуст"}</option>
            ${refs.depts.map((d) => `<option${d.name === refs.myDepartment ? " selected" : ""}>${esc(d.name)}</option>`).join("")}
          </select>
          ${refs.depts.length ? "" : `<div class="as-note" style="margin-top:6px">Отделы ещё не заведены — обратитесь в отдел ИТ</div>`}</div>
      </div>
      <div class="form-row" style="margin-bottom:0">
        <div><div class="field-label">Кабинет</div><input class="field-input" id="acRoom" maxlength="20"></div>
        <div><div class="field-label">Внутренний тел.</div><input class="field-input" id="acInt" maxlength="20"></div>
      </div>
    </div>
    <div class="form-card" id="acAccessCard">
      <div class="form-card-title">Необходимо предоставить доступ</div>
      <div class="form-card-sub">Отметьте программы, которые нужны сотруднику</div>
      <div class="as-checks" id="acProgs">
        ${refs.programs.map((p) => `<label class="as-check"><input type="checkbox" value="${esc(p)}"><span>${esc(p)}</span></label>`).join("")}
      </div>
      <div class="field-label" style="margin-top:16px">Формы в ЦСОД (через запятую)</div>
      <input class="field-input" id="acCsod" maxlength="1000" placeholder="напр. 1-Т, П-1, П-4" style="margin-bottom:0">
    </div>
    <div class="form-card">
      <div class="field-label">Комментарий</div>
      <textarea class="field-input" id="acComment" rows="3" maxlength="1000" style="resize:vertical;margin-bottom:0" placeholder="С какой даты, чьи права скопировать, до какого числа блокировать…"></textarea>
    </div>
    <div class="form-foot">
      <div class="hint" id="acHint">После отправки скачайте служебную записку: её подписывает начальник отдела сотрудника</div>
      <div class="actions">
        <button class="btn-text" id="acCancel">Отмена</button>
        <button class="btn-send" id="acSend">Отправить заявку</button>
      </div>
    </div>
    <div id="acDone"></div>`;

  const $ = (id) => box.querySelector("#" + id);
  const syncType = () => {
    box.querySelectorAll("#acType .prio-chip").forEach((b) => b.classList.toggle("active", b.dataset.t === type));
    $("acAccessCard").hidden = !needsAccess();
    $("acPostStar").hidden = type !== "register";
  };
  box.querySelectorAll("#acType .prio-chip").forEach((b) => { b.onclick = () => { type = b.dataset.t; syncType(); }; });
  syncType();
  $("acCancel").onclick = () => (onCancel ? onCancel() : setView("inbox"));

  $("acSend").onclick = async () => {
    const body = {
      type, last_name: $("acLast").value, first_name: $("acFirst").value, middle_name: $("acMiddle").value,
      post: $("acPost").value, department: $("acDept").value, room: $("acRoom").value,
      phone_int: $("acInt").value,
      programs: needsAccess() ? [...box.querySelectorAll("#acProgs input:checked")].map((c) => c.value) : [],
      csod_forms: needsAccess() ? $("acCsod").value : "", comment: $("acComment").value,
    };
    // Общая аварийная учётка: кто подаёт — из поля над выбором отдела (renderCreate).
    const requesterEl = document.getElementById("cRequester");
    if (requesterEl) body.requester_name = requesterEl.value.trim();
    const required = [["acLast", body.last_name], ["acFirst", body.first_name], ["acDept", body.department]];
    if (type === "register") required.push(["acPost", body.post]);
    let bad = false;
    for (const [id, v] of required) { const miss = !String(v).trim(); $(id).classList.toggle("invalid", miss); bad = bad || miss; }
    if (requesterEl) { const miss = !body.requester_name; requesterEl.classList.toggle("invalid", miss); bad = bad || miss; }
    $("acHint").classList.toggle("invalid", bad);
    if (bad) { $("acHint").textContent = requesterEl && !body.requester_name ? "Укажите своё ФИО вверху и заполните отмеченные поля" : "Заполните отмеченные поля"; return; }
    $("acHint").textContent = "После отправки скачайте служебную записку: её подписывает начальник отдела сотрудника";
    $("acSend").disabled = true;
    try {
      const { ticket, tickets } = await api("/assistant/access", { method: "POST", body });
      // Программы разных исполнителей — разные заявки; записка одна, с полным списком.
      const list = tickets && tickets.length ? tickets : [{ ...ticket, programs: [] }];
      const many = list.length > 1;
      toast(many ? `Отправлено заявок: ${list.length}` : `Заявка ${ticket.display_id} отправлена`);
      $("acDone").innerHTML = `
        <div class="as-done">
          <span class="as-done-ic">${icon("check", 18)}</span>
          <div><b>${many ? `Отправлено заявок: ${list.length}` : `Заявка ${esc(ticket.display_id)} отправлена`}</b>
            ${many ? `<ul class="as-done-list">${list.map((t) => `<li><b>${esc(t.display_id)}</b> — ${esc(t.department)}${t.programs.length ? `: ${esc(t.programs.join(", "))}` : ""}</li>`).join("")}</ul>` : ""}
            <small>Распечатайте служебную записку${many ? " — она одна на все заявки —" : ""} и подпишите у начальника своего отдела</small></div>
          <button class="btn btn-ghost" id="acDoc">${icon("download", 15)} Служебная записка</button>
          ${isSharedUser() ? "" : `<button class="btn btn-ghost" id="acOpen">${many ? "Открыть первую" : "Открыть заявку"}</button>`}
        </div>`;
      $("acDoc").onclick = () => asstDownload(`/assistant/access/${ticket.id}/doc`);
      if ($("acOpen")) $("acOpen").onclick = async () => {
        try { setView("detail", (await api(`/tickets/${ticket.id}`)).ticket); } catch (e) { toast(e.message, true); }
      };
      $("acDone").scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (e) {
      toast(e.message, true);
      $("acSend").disabled = false;
    }
  };
}

/** Анкета в карточке заявки (заявка на доступ). */
function ticketFormCard(ticket) {
  const d = ticket.form.data || {};
  const phones = [d.phone_int && `внутр. ${d.phone_int}`, d.phone_ext && `внеш. ${d.phone_ext}`, d.phone_mobile && `моб. ${d.phone_mobile}`].filter(Boolean).join(", ");
  // Анкета, разделённая по исполнителям: в этой заявке — свои программы,
  // остальные ушли соседними заявками (их номера — ниже).
  const split = Array.isArray(d.ticket_programs);
  const related = (d.related || []).map((r) => `${r.display_id} — ${r.department}${r.programs && r.programs.length ? `: ${r.programs.join(", ")}` : ""}`).join("\n");
  const rows = [
    ["Тип", d.typeLabel], ["Сотрудник", d.fio], ["Должность", d.post], ["Отдел", d.department],
    ["Кабинет", d.room], ["Телефоны", phones],
    [split ? "Программы в этой заявке" : "Программы", (split ? d.ticket_programs : d.programs || []).join(", ")],
    ["Формы ЦСОД", d.csod_forms], ["Комментарий", d.comment],
    ["Другие заявки по анкете", related],
  ].filter(([, v]) => v);
  return `
    <div class="card" style="margin-bottom:16px;">
      <div class="section-label" style="display:flex;justify-content:space-between;align-items:center">Анкета сотрудника
        <a class="btn btn-ghost as-btn-sm" href="/api/assistant/access/${ticket.id}/doc">${icon("download", 14)} Служебная записка</a></div>
      <div class="as-kv">${rows.map(([k, v]) => `<div class="k">${esc(k)}</div><div class="v">${esc(v)}</div>`).join("")}</div>
    </div>`;
}

// ---- Заявка на доступ: Настройки → Заявка на доступ --------------------------

/**
 * Блок «Заявка на доступ» (Настройки → Заявка на доступ): отделы и начальники,
 * какой отдел — ИТ (его начальнику адресована служебная записка), в какую
 * очередь идут заявки, списки программ и должностей.
 */
async function renderAccessAdmin(box) {
  let g;
  try { g = await api("/assistant/settings/general"); } catch (e) { box.innerHTML = `<div class="empty-state">${esc(e.message)}</div>`; return; }
  const itMissing = !g.itDept;
  box.innerHTML = `
    <div class="section-label">Заявка на доступ сотрудника</div>
    <div class="as-note" style="margin-bottom:14px;max-width:820px">Сотрудник заполняет её на экране «Новая заявка» (плитка «Заявка на доступ»).
      Служебная записка по ней адресована <b>начальнику отдела ИТ</b> и подписывается начальником отдела сотрудника — поэтому нужны отделы с начальниками; у отдела ИТ — ещё ФИО начальника «кому?».
      В заявке сотрудник выбирает отдел <b>из этого списка</b> (свой отдел из домена подставляется, если название совпадает), вписать другой нельзя.</div>
    ${itMissing ? `<div class="warn-box">Не выбран отдел ИТ — в служебной записке будет пустая шапка «кому». Выберите его ниже, после того как добавите в список.</div>` : ""}
    ${g.itChiefDatMissing ? `<div class="warn-box">У начальника отдела ИТ не заполнено ФИО «кому?» — в шапке записки оно будет без склонения. Откройте отдел ИТ в списке ниже и впишите, например, «Иванову И.И.».</div>` : ""}
    <div class="form-row">
      <div><div class="field-label">Отдел ИТ — кому адресована служебная записка</div>
        <select id="axIt" class="field-select"><option value="">— не выбран —</option>${g.orgDepts.map((d) => `<option ${d === g.itDept ? "selected" : ""}>${esc(d)}</option>`).join("")}</select></div>
      <div><div class="field-label">В какую очередь попадает заявка</div>
        <select id="axQueue" class="field-select">${g.accessDepts.map((d) => `<option ${d === (g.accessDept || g.accessDepts[0]) ? "selected" : ""}>${esc(d)}</option>`).join("")}</select></div>
    </div>
    <div class="form-row">
      <div><div class="field-label">Программы — по одной на строку</div>
        <textarea class="field-input" id="axProgs" rows="7" style="resize:vertical">${esc(g.programs.join("\n"))}</textarea></div>
      <div><div class="field-label">Должности — по одной на строку</div>
        <textarea class="field-input" id="axPosts" rows="7" style="resize:vertical">${esc(g.posts.join("\n"))}</textarea></div>
    </div>
    <div class="field-label" style="margin-top:4px">Кто выполняет доступ к программе</div>
    <div class="as-note" style="margin-bottom:8px;max-width:820px">Программы, отданные группе, уходят ей <b>отдельной заявкой</b> — со своим номером, уведомлениями и закрытием.
      Остальные — одной заявкой в очередь выше. Служебная записка остаётся одна, со всеми программами.
      Группу из нескольких учёток (например, «АДМ») заводят в Настройках → Люди и группы → Группы исполнителей; её можно скрыть из «Новой заявки» — здесь она всё равно есть.</div>
    <div class="ax-map" id="axMap"></div>
    <div style="display:flex;justify-content:flex-end;margin-bottom:22px"><button class="btn btn-wire" id="axSave">Сохранить</button></div>
    <div id="axDepts"></div>`;
  const lines = (id) => box.querySelector(id).value.split("\n").map((x) => x.trim()).filter(Boolean);
  // Соответствие рисуется по тексту поля программ — и заново при его правке,
  // с уже выбранными значениями: дописанную программу видно сразу, до сохранения.
  const map = { ...(g.programExecutors || {}) };
  const queueName = () => box.querySelector("#axQueue").value;
  const drawMap = () => {
    const progs = lines("#axProgs");
    box.querySelector("#axMap").innerHTML = progs.length
      ? progs.map((p) => `
        <div class="ax-map-row"><span class="ax-map-prog">${esc(p)}</span>
          <select class="field-select" data-prog="${esc(p)}">
            <option value="">— общая очередь (${esc(queueName())}) —</option>
            ${g.executorGroups.map((e) => `<option value="${esc(e.role)}" ${map[p] === e.role ? "selected" : ""}>${esc(e.name)}</option>`).join("")}
          </select></div>`).join("")
      : `<div class="as-note">Список программ пуст.</div>`;
    box.querySelectorAll("#axMap select").forEach((sel) => { sel.onchange = () => { map[sel.dataset.prog] = sel.value; }; });
  };
  drawMap();
  box.querySelector("#axProgs").addEventListener("input", drawMap);
  box.querySelector("#axQueue").addEventListener("change", drawMap);
  box.querySelector("#axSave").onclick = async () => {
    try {
      await api("/assistant/settings/general", { method: "PUT", body: {
        itDept: box.querySelector("#axIt").value, accessDept: box.querySelector("#axQueue").value,
        programs: lines("#axProgs"), posts: lines("#axPosts"),
        programExecutors: Object.fromEntries(lines("#axProgs").filter((p) => map[p]).map((p) => [p, map[p]])),
      } });
      asstRefsCache = null;
      toast("Сохранено");
      renderAccessAdmin(box);
    } catch (e) { toast(e.message, true); }
  };
  // Добавили или переименовали отдел — список «отдел ИТ» надо перечитать.
  await asstDictEditor(box.querySelector("#axDepts"), "depts", g, () => renderAccessAdmin(box));
}

// ---- Настройки → Ассистент: Акты и Рассылки (администратор) -------------------

// Справочники — одна форма на все: поле, подпись, подсказка.
const ASST_DICTS = {
  depts: {
    title: "Отделы и начальники", add: "Добавить отдел",
    sub: "Должность начальника и склонение названия отдела подставляются сами. ФИО «кому?» заполняется только у отдела ИТ — для шапки служебной записки «Начальнику отдела … Иванову И.И.»",
    cols: [["name", "Отдел"], ["chief_name", "Начальник"], ["sort", "Порядок"]],
    fields: [
      ["name", "Название отдела *", "Отдел статистики цен"],
      ["chief_name", "Начальник (Фамилия И.О.)", "Иванов И.И."],
      // «Кому?» нужно только в шапке записки, а адресована она начальнику отдела ИТ.
      ["chief_name_dat", "Начальник — кому?", "Иванову И.И. — для шапки записки", "", (item, g) => !!item && !!g && item.name === g.itDept],
      ["sort", "Порядок", "0"],
    ],
  },
  people: {
    title: "Подписанты актов", add: "Добавить",
    sub: "Админы ИТ выбираются в актах в «Составил» (в акте на списание — ещё «Вторая подпись»); подписи в акте идут по «Порядку»: меньше — выше. Руководитель — в «УТВЕРЖДАЮ» актов на ремонт и ведомости. Председатель и члены комиссии — только для своего бланка акта на списание, во встроенном их нет. Начальник отдела ИТ берётся из справочника отделов (Настройки → Заявка на доступ)",
    cols: [["role", "Роль"], ["name", "Фамилия И.О."], ["post", "Должность"], ["sort", "Порядок"]],
    fields: [
      ["role", "Роль *", "", "role"], ["name", "Фамилия И.О. *", "Иванов И.И."], ["name_dat", "Фамилия И.О. — кому?", "Иванову И.И."],
      ["post", "Должность", "Руководитель"], ["post_dat", "Должность — кому?", "Руководителю"], ["sort", "Порядок", "0"],
    ],
  },
  rules: {
    title: "Типовые неисправности", add: "Добавить",
    sub: "Готовые тексты для акта на ремонт: выбрали вид неисправности в форме акта — описание, работы и остатки подставились (их можно поправить)",
    cols: [["title", "Вид"], ["defect", "Неисправность"], ["repair_works", "Работы"]],
    fields: [
      ["title", "Вид неисправности *", "Принтер: износ термоузла"],
      ["defect", "Неисправность (по одной на строку)", "", "text"], ["repair_works", "Работы (по одной на строку)", "", "text"],
      ["remains", "Что остаётся после ремонта", ""], ["sort", "Порядок", "0"],
    ],
  },
  reasons: {
    title: "Причины списания", add: "Добавить причину",
    sub: "Готовые тексты «выявлены недостатки» для акта на списание",
    cols: [["title", "Название"], ["reason", "Текст"]],
    fields: [["title", "Название *", "Выгорела матрица"], ["reason", "Текст для акта *", "", "text"]],
  },
};

/** Вкладка tab настроек Ассистента — в контейнер box. */
async function renderAsstSettings(box, tab) {
  box.innerHTML = `<div class="spinner">Загрузка…</div>`;
  try {
    const general = ["general", "people"].includes(tab) ? await api("/assistant/settings/general") : null;
    if (tab === "general") return asstSettingsGeneral(box, general);
    if (tab === "people") {
      box.innerHTML = `<div id="asItAdm"></div><div id="asPeople"></div>`;
      const again = () => renderAsstSettings(box, "people");
      const people = await asstDictEditor(box.querySelector("#asPeople"), "people", general, again);
      return asstItAdminsHint(box.querySelector("#asItAdm"), general, people, again);
    }
    if (tab === "rules") {
      box.innerHTML = `<div id="asD1"></div><div id="asD2" style="margin-top:28px"></div>`;
      await asstDictEditor(box.querySelector("#asD1"), "rules", general);
      return asstDictEditor(box.querySelector("#asD2"), "reasons", general);
    }
    if (tab === "templates") return asstSettingsTemplates(box);
    if (tab === "mail") return mailSettingsTab(box);
  } catch (e) {
    box.innerHTML = `<div class="empty-state">${esc(e.message)}</div>`;
  }
}

function asstSettingsGeneral(box, g) {
  box.innerHTML = `
    <div class="form-narrow" style="margin:0;max-width:760px">
      <div class="form-card">
        <div class="form-row" style="margin-bottom:0">
          <div><div class="field-label">Организация — как в документах</div><input class="field-input" id="gOrg" value="${esc(g.orgName)}"></div>
          <div><div class="field-label">Первый номер акта в ${g.year} году</div>
            <input class="field-input" id="gStart" type="number" min="1" value="${g.actStart}" style="max-width:160px;margin-bottom:4px">
            <div class="as-note">Если в этом году акты уже составлялись вне Ассистента, нумерация продолжится с этого номера</div></div>
        </div>
      </div>
      <div class="as-note" style="margin:-4px 0 14px">Заявка на доступ, отделы и начальники — в Настройках → Заявка на доступ.</div>
      <div class="form-foot"><div class="actions"><button class="btn btn-wire" id="gSave">Сохранить</button></div></div>
    </div>`;
  box.querySelector("#gSave").onclick = async () => {
    try {
      await api("/assistant/settings/general", { method: "PUT", body: {
        orgName: box.querySelector("#gOrg").value, actStart: box.querySelector("#gStart").value,
      } });
      asstRefsCache = null;
      toast("Сохранено");
    } catch (e) { toast(e.message, true); }
  };
}

/** Таблица справочника с добавлением, правкой и удалением. onChange — после любого изменения. */
async function asstDictEditor(box, dictId, general, onChange) {
  const d = ASST_DICTS[dictId];
  const { items } = await api(`/assistant/settings/dict/${dictId}`);
  const roles = (general && general.roles) || {};
  const cell = (it, key) => key === "role" ? esc(roles[it.role] || it.role)
    : esc(it[key] === null || it[key] === undefined || it[key] === "" ? "—" : it[key]);
  box.innerHTML = `
    <div class="as-dict-head"><div><div class="as-h">${esc(d.title)}</div><div class="as-note">${esc(d.sub)}</div></div>
      <button class="btn btn-ghost" data-add>${icon("plus", 15)} ${esc(d.add)}</button></div>
    ${items.length ? `<div class="as-table-wrap"><table class="as-table as-click"><thead><tr>${d.cols.map(([, l]) => `<th>${esc(l)}</th>`).join("")}<th></th></tr></thead><tbody>
      ${items.map((it) => `<tr data-id="${it.id}">${d.cols.map(([k]) => `<td>${cell(it, k)}</td>`).join("")}
        <td class="as-row-act"><button class="as-icon-btn" data-rm="${it.id}" title="Удалить">${icon("trash", 14)}</button></td></tr>`).join("")}
      </tbody></table></div>` : `<div class="as-empty">Пока пусто</div>`}`;
  const reload = onChange || (() => asstDictEditor(box, dictId, general));
  box.querySelector("[data-add]").onclick = () => asstDictForm(dictId, null, general, reload);
  box.querySelectorAll("tr[data-id]").forEach((tr) => {
    tr.onclick = (e) => { if (!e.target.closest("[data-rm]")) asstDictForm(dictId, items.find((x) => x.id === Number(tr.dataset.id)), general, reload); };
  });
  box.querySelectorAll("[data-rm]").forEach((b) => {
    b.onclick = async () => {
      if (!(await uiConfirm("Удалить запись?", { ok: "Удалить", danger: true }))) return;
      try { await api(`/assistant/settings/dict/${dictId}/${b.dataset.rm}`, { method: "DELETE" }); asstRefsCache = null; reload(); } catch (e) { toast(e.message, true); }
    };
  });
  return items;
}

/**
 * Над справочником подписантов: админы ИТ Центра (администраторы и
 * исполнители ИТ), которых в нём нет, и кнопка перенести их. Пока в
 * справочнике нет ни одного админа ИТ, в актах предлагаются как раз они —
 * но без должностей: должности и порядок подписей задаются только здесь.
 */
function asstItAdminsHint(box, general, items, onDone) {
  const inList = new Set(items.filter((p) => p.role === "responsible").map((p) => p.name.trim().toLowerCase()));
  const missing = (general.itAdmins || []).filter((n) => !inList.has(n.toLowerCase()));
  if (!missing.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="note-box" style="align-items:center;justify-content:space-between;font-size:12.5px">
    <div>${inList.size
      ? `Админы ИТ из Центра, которых нет в списке: <b>${esc(missing.join(", "))}</b>.`
      : `Админов ИТ в списке пока нет — в актах предлагаются администраторы и исполнители ИТ из Центра: <b>${esc(missing.join(", "))}</b>, без должностей. Перенесите их в список, чтобы вписать должности и порядок подписей.`}</div>
    <button class="btn btn-ghost" style="white-space:nowrap" data-import>${icon("plus", 15)} Добавить в список</button></div>`;
  box.querySelector("[data-import]").onclick = async () => {
    try {
      const r = await api("/assistant/settings/people/it-admins", { method: "POST" });
      asstRefsCache = null;
      toast(r.added.length ? `Добавлено: ${r.added.length}. Откройте каждого и впишите должность` : "Все уже в списке");
      onDone();
    } catch (e) { toast(e.message, true); }
  };
}

function asstDictForm(dictId, item, general, onSaved) {
  const d = ASST_DICTS[dictId];
  const v = (k) => (item && item[k] !== null && item[k] !== undefined ? item[k] : "");
  const field = ([k, label, ph, kind]) => {
    if (kind === "role") {
      return `<div class="as-f"><div class="field-label">${esc(label)}</div><select data-k="${k}" class="field-select">
        ${Object.entries(general.roles).map(([id, l]) => `<option value="${id}" ${v(k) === id ? "selected" : ""}>${esc(l)}</option>`).join("")}</select></div>`;
    }
    if (kind === "text") {
      return `<div class="as-f wide"><div class="field-label">${esc(label)}</div>
        <textarea class="field-input" data-k="${k}" rows="3" placeholder="${esc(ph)}" style="resize:vertical">${esc(v(k))}</textarea></div>`;
    }
    return `<div class="as-f${k === "sort" ? " small" : ""}"><div class="field-label">${esc(label)}</div>
      <input class="field-input" data-k="${k}" value="${esc(v(k))}" placeholder="${esc(ph)}" ${k === "sort" ? 'type="number"' : ""}></div>`;
  };
  const m = asstModal(item ? "Правка" : d.add, `
    <div class="as-grid">${d.fields.filter((f) => !f[4] || f[4](item, general)).map(field).join("")}</div>
    <div class="td-form-foot"><span class="td-form-err" id="dfErr"></span>
      <button class="btn btn-text" data-cancel>Отмена</button><button class="btn btn-wire" data-save>Сохранить</button></div>`, { wide: d.fields.length > 5 });
  m.el.querySelector("[data-cancel]").onclick = m.close;
  m.el.querySelector("[data-save]").onclick = async () => {
    const body = {};
    m.el.querySelectorAll("[data-k]").forEach((el) => { body[el.dataset.k] = el.value; });
    try {
      if (item) await api(`/assistant/settings/dict/${dictId}/${item.id}`, { method: "PUT", body });
      else await api(`/assistant/settings/dict/${dictId}`, { method: "POST", body });
      asstRefsCache = null;
      m.close();
      onSaved();
    } catch (e) { m.el.querySelector("#dfErr").textContent = e.message; }
  };
}

async function asstSettingsTemplates(box) {
  const { templates } = await api("/assistant/settings/templates");
  box.innerHTML = `
    <div class="as-note" style="margin-bottom:16px;max-width:820px">Встроенные бланки работают сразу. Свой бланк — обычный документ Word с метками:
      <code>{поле}</code> подставляет значение, <code>{#список}…{/}</code> в строке таблицы повторяет строку для каждой позиции.
      Шаблоны прежнего «Ассистента» подходят как есть. Проще всего скачать встроенный, поправить оформление и загрузить.</div>
    ${templates.map((t) => `
      <div class="as-tpl">
        <div class="as-tpl-main">
          <div class="as-tpl-t">${esc(t.label)} ${t.custom ? `<span class="as-badge blue">свой</span>` : `<span class="as-badge">встроенный</span>`}</div>
          ${t.custom ? `<div class="as-note">${esc(t.custom.filename)} · ${esc(t.custom.uploaded_by || "")} · ${esc(fmtDate(t.custom.uploaded_at))}</div>` : ""}
          <div class="as-tags">Метки: ${esc(t.tags)}</div>
        </div>
        <div class="as-tpl-act">
          <button class="btn btn-ghost as-btn-sm" data-get="${t.kind}">${icon("download", 14)} Скачать</button>
          ${t.custom ? `<button class="btn btn-ghost as-btn-sm" data-def="${t.kind}">Встроенный</button>` : ""}
          <button class="btn btn-ghost as-btn-sm" data-up="${t.kind}">${icon("upload", 14)} Загрузить свой</button>
          ${t.custom ? `<button class="btn btn-text as-btn-sm" data-reset="${t.kind}">Вернуть встроенный</button>` : ""}
        </div>
      </div>`).join("")}
    <input type="file" id="tplFile" accept=".docx" hidden>`;
  let kind = null;
  const file = box.querySelector("#tplFile");
  box.querySelectorAll("[data-get]").forEach((b) => { b.onclick = () => asstDownload(`/assistant/settings/templates/${b.dataset.get}`); });
  box.querySelectorAll("[data-def]").forEach((b) => { b.onclick = () => asstDownload(`/assistant/settings/templates/${b.dataset.def}/default`); });
  box.querySelectorAll("[data-up]").forEach((b) => { b.onclick = () => { kind = b.dataset.up; file.value = ""; file.click(); }; });
  file.onchange = async () => {
    if (!file.files[0]) return;
    const fd = new FormData();
    fd.append("file", file.files[0]);
    try {
      const r = await api(`/assistant/settings/templates/${kind}`, { method: "POST", body: fd });
      toast(`Шаблон загружен. Метки в нём: ${r.tags.join(", ") || "нет"}`);
      asstSettingsTemplates(box);
    } catch (e) { toast(e.message, true); }
  };
  box.querySelectorAll("[data-reset]").forEach((b) => {
    b.onclick = async () => {
      if (!(await uiConfirm("Вернуть встроенный шаблон? Загруженный будет удалён.", { ok: "Вернуть встроенный", danger: true }))) return;
      try { await api(`/assistant/settings/templates/${b.dataset.reset}`, { method: "DELETE" }); asstSettingsTemplates(box); } catch (e) { toast(e.message, true); }
    };
  });
}
