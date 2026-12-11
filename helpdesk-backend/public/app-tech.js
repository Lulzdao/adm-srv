// ====== Ассистент: учёт техники ======
//
// Общая таблица отдела ИТ: имя хоста, версия системы, инвентарный номер,
// кабинет «откуда → куда», примечание и свои столбцы. Её ведут одновременно:
// - ячейка сохраняется сама, когда из неё уходят (Enter, Tab, щелчок мимо);
// - с правкой уходит значение, которое человек видел, когда начал править
//   (data-orig). Кто-то успел поменять ячейку раньше — сервер отвечает 409,
//   и человек сам решает, чьё значение оставить;
// - раз в несколько секунд экран спрашивает сервер «есть ли новее моего rev» и
//   перерисовывает таблицу, не сбивая ячейку, в которой сейчас печатают.
//
// Сервер — routes/tech.js. Всё, что пришло из базы, — в разметку только через esc().

const TECH_POLL_MS = 4000;
let tech = null; // { rev, fields, columns, rows, q, tab, sort: { key, dir } }

/** «Иванов Иван Иванович» -> «Иванов И. И.» */
function techShortName(full) {
  const [last, ...rest] = String(full || "").trim().split(/\s+/);
  return last ? [last, ...rest.map((p) => p[0] + ".")].join(" ") : "";
}

/** Значение ячейки строки по ключу столбца: встроенный (host…) или свой (c12). */
function techValue(row, key) {
  if (key === "created_at") return row.created_at || "";
  const m = /^c(\d+)$/.exec(key);
  return (m ? row.extra[m[1]] : row[key]) ?? "";
}

async function renderAsstTech(main) {
  if (!tech) tech = { q: "", tab: "live", sort: { key: "id", dir: -1 } };
  main.innerHTML = `
    ${asstTopbar("Учёт техники", `
      <button class="btn btn-wire" id="tAdd">${icon("plus", 15)} Добавить технику</button>
      <button class="btn btn-ghost" id="tCol">${icon("plus", 15)} Столбец</button>
      <button class="btn btn-ghost" id="tXlsx">${icon("download", 15)} Выгрузить в Excel</button>`)}
    <div class="page">
      <div class="filters-row">
        <div class="search-wrap"><span class="search-icon">${icon("search", 15)}</span>
          <input class="input" id="tQ" placeholder="Поиск по всем столбцам" value="${esc(tech.q)}"></div>
        <div class="toggle-group" id="tTabs"></div>
        <span class="as-sub" id="tHint">Ячейка сохраняется сама. Изменения коллег появляются без обновления страницы.</span>
      </div>
      <div id="tList"><div class="spinner">Загрузка…</div></div>
    </div>`;
  const $ = (id) => main.querySelector("#" + id);
  const alive = () => state.view === "asst:tech" && main.querySelector("#tList");
  let painting = false;

  async function load(initial) {
    let data;
    try { data = await api("/assistant/tech" + (initial || !tech.rev ? "" : `?rev=${tech.rev}`)); } catch (e) {
      if (initial) $("tList").innerHTML = `<div class="empty-state">${esc(e.message)}</div>`;
      return;
    }
    if (!alive() || data.unchanged) return;
    Object.assign(tech, { rev: data.rev, fields: data.fields, columns: data.columns, rows: data.rows });
    paint();
  }

  // ---- Отрисовка ----

  function allCols() {
    return [
      ...tech.fields.map((f) => ({ key: f.key, title: f.title, group: f.group, wide: f.key === "note" })),
      ...tech.columns.map((c) => ({ key: "c" + c.id, title: c.title, custom: c, wide: true })),
    ];
  }

  function visibleRows() {
    const deleted = tech.tab === "deleted";
    const q = tech.q.trim().toLowerCase();
    const cols = allCols();
    const rows = tech.rows.filter((r) => Boolean(r.deleted_at) === deleted)
      .filter((r) => !q || [...cols.map((c) => techValue(r, c.key)), r.created_by_name || ""].some((v) => String(v).toLowerCase().includes(q)));
    const { key, dir } = tech.sort;
    const cmp = (a, b) => (key === "id" ? a.id - b.id
      : String(techValue(a, key)).localeCompare(String(techValue(b, key)), "ru", { numeric: true, sensitivity: "base" }) || a.id - b.id);
    return rows.sort((a, b) => cmp(a, b) * dir);
  }

  function sortMark(key) {
    if (tech.sort.key !== key) return "";
    return `<span class="tech-sort">${tech.sort.dir > 0 ? "▲" : "▼"}</span>`;
  }

  function cellHtml(row, col, editable) {
    const v = techValue(row, col.key);
    if (!editable) return `<td class="tech-ro">${esc(v)}</td>`;
    const attrs = `class="tech-in" data-id="${row.id}" data-f="${col.key}" data-orig="${esc(v)}" aria-label="${esc(col.group ? `${col.group}: ${col.title}` : col.title)}"`;
    return col.wide
      ? `<td><textarea ${attrs} rows="1">${esc(v)}</textarea></td>`
      : `<td><input ${attrs} value="${esc(v)}"></td>`;
  }

  function paint() {
    const cols = allCols();
    const live = tech.rows.filter((r) => !r.deleted_at).length;
    const gone = tech.rows.length - live;
    $("tTabs").innerHTML = `
      <button class="toggle-btn${tech.tab === "live" ? " active" : ""}" data-tab="live">В учёте · ${live}</button>
      <button class="toggle-btn${tech.tab === "deleted" ? " active" : ""}" data-tab="deleted">Удалённые · ${gone}</button>`;
    $("tTabs").querySelectorAll("[data-tab]").forEach((b) => { b.onclick = () => { tech.tab = b.dataset.tab; paint(); }; });

    // Ячейку, в которой сейчас печатают, переносим в новую таблицу как есть: с
    // недопечатанным текстом, курсором и тем значением, с которого начали.
    const act = document.activeElement;
    const keep = act && act.classList && act.classList.contains("tech-in") && $("tList").contains(act)
      ? { id: act.dataset.id, f: act.dataset.f, value: act.value, orig: act.dataset.orig, s: act.selectionStart, e: act.selectionEnd }
      : null;

    const rows = visibleRows();
    const editable = tech.tab === "live";
    const plain = (c) => `<th rowspan="2" data-sort="${c.key}" class="tech-th${c.wide ? " tech-wide" : ""}">${esc(c.title)}${sortMark(c.key)}${c.custom ? `
      <span class="tech-col-act"><button class="as-icon-btn" data-col-edit="${c.custom.id}" title="Переименовать столбец">${icon("edit", 13)}</button><button class="as-icon-btn" data-col-rm="${c.custom.id}" title="Удалить столбец">${icon("trash", 13)}</button></span>` : ""}</th>`;
    const head1 = [];
    const head2 = [];
    head1.push(`<th rowspan="2" data-sort="id" class="tech-th">Добавлено${sortMark("id")}</th>`);
    cols.forEach((c, i) => {
      if (!c.group) { head1.push(plain(c)); return; }
      if (!cols[i - 1] || cols[i - 1].group !== c.group) head1.push(`<th colspan="${cols.filter((x) => x.group === c.group).length}" class="tech-group">${esc(c.group)}</th>`);
      head2.push(`<th data-sort="${c.key}" class="tech-th tech-sub">${esc(c.title)}${sortMark(c.key)}</th>`);
    });
    head1.push(`<th rowspan="2"></th>`);

    const empty = !rows.length
      ? `<div class="empty-state">${tech.q ? "Ничего не найдено." : editable ? "Пока пусто. Нажмите «Добавить технику» — строка появится у всех." : "Удалённых строк нет."}</div>`
      : "";
    painting = true;
    $("tList").innerHTML = `
      <div class="as-table-wrap"><table class="as-table tech-table">
        <thead><tr>${head1.join("")}</tr><tr>${head2.join("")}</tr></thead>
        <tbody>${rows.map((r) => `<tr data-row="${r.id}">
          <td class="tech-meta" title="${esc([
            `Добавил: ${r.created_by_name || "—"}, ${fmtDate(r.created_at)}`,
            r.updated_at ? `Изменил: ${r.updated_by_name || "—"}, ${fmtDate(r.updated_at)}` : "",
            r.deleted_at ? `Удалил: ${r.deleted_by_name || "—"}, ${fmtDate(r.deleted_at)}` : "",
          ].filter(Boolean).join("\n"))}">
            <div class="nowrap">${esc(fmtDate(r.created_at).split(",")[0])}</div><div class="as-sub nowrap">${esc(techShortName(r.created_by_name))}</div></td>
          ${cols.map((c) => cellHtml(r, c, editable)).join("")}
          <td class="as-row-act">
            <button class="as-icon-btn" data-hist="${r.id}" title="История строки">${icon("clock", 15)}</button>
            ${editable
              ? `<button class="as-icon-btn" data-rm="${r.id}" title="Удалить строку">${icon("trash", 14)}</button>`
              : `<button class="btn btn-wire as-btn-sm" data-back="${r.id}">Вернуть</button>`}
          </td></tr>`).join("")}</tbody></table></div>${empty}`;

    const list = $("tList");
    list.querySelectorAll("textarea.tech-in").forEach(autoGrow);
    if (keep) {
      const el = list.querySelector(`.tech-in[data-id="${keep.id}"][data-f="${keep.f}"]`);
      if (el) {
        el.value = keep.value;
        el.dataset.orig = keep.orig;
        el.focus({ preventScroll: true });
        try { el.setSelectionRange(keep.s, keep.e); } catch { /* не текстовое поле */ }
        if (el.tagName === "TEXTAREA") autoGrow(el);
      } else if (keep.value !== keep.orig) {
        toast("Строку, которую вы правили, удалили или скрыл поиск — правка не сохранена", true);
      }
    }
    painting = false;

    list.querySelectorAll("[data-sort]").forEach((th) => {
      th.onclick = (e) => {
        if (e.target.closest("button")) return;
        const key = th.dataset.sort;
        tech.sort = tech.sort.key === key ? { key, dir: -tech.sort.dir } : { key, dir: key === "id" ? -1 : 1 };
        paint();
      };
    });
    list.querySelectorAll(".tech-in").forEach((el) => {
      el.addEventListener("blur", () => { if (!painting) save(el); });
      el.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { el.value = el.dataset.orig; el.blur(); }
        else if (e.key === "Enter" && !(el.tagName === "TEXTAREA" && e.shiftKey)) { e.preventDefault(); el.blur(); }
      });
      if (el.tagName === "TEXTAREA") el.addEventListener("input", () => autoGrow(el));
    });
    list.querySelectorAll("[data-rm]").forEach((b) => { b.onclick = () => removeRow(Number(b.dataset.rm)); });
    list.querySelectorAll("[data-back]").forEach((b) => { b.onclick = () => restoreRow(Number(b.dataset.back)); });
    list.querySelectorAll("[data-hist]").forEach((b) => { b.onclick = () => showHistory(Number(b.dataset.hist)); });
    list.querySelectorAll("[data-col-edit]").forEach((b) => { b.onclick = () => renameColumn(Number(b.dataset.colEdit)); });
    list.querySelectorAll("[data-col-rm]").forEach((b) => { b.onclick = () => removeColumn(Number(b.dataset.colRm)); });
  }

  function autoGrow(el) {
    el.style.height = "auto";
    el.style.height = el.scrollHeight + 2 + "px";
  }

  function putRow(row) {
    const i = tech.rows.findIndex((r) => r.id === row.id);
    if (i >= 0) tech.rows[i] = row; else tech.rows.push(row);
  }

  // ---- Правка ----

  async function save(el, prevOverride) {
    const id = Number(el.dataset.id);
    const field = el.dataset.f;
    const value = el.value;
    const prev = prevOverride !== undefined ? prevOverride : el.dataset.orig;
    if (prevOverride === undefined && value.trim() === prev.trim()) { el.value = prev; return; }
    try {
      const r = await api(`/assistant/tech/${id}`, { method: "PATCH", body: { field, value, prev } });
      putRow(r.row);
      const now = techValue(r.row, field);
      // Пока сохраняли, таблицу могли перерисовать: ищем ячейку заново.
      const cell = main.querySelector(`.tech-in[data-id="${id}"][data-f="${field}"]`);
      if (cell) {
        cell.dataset.orig = now;
        if (document.activeElement !== cell) cell.value = now;
        cell.closest("td").classList.add("tech-saved");
        setTimeout(() => cell.closest("td") && cell.closest("td").classList.remove("tech-saved"), 900);
      }
    } catch (e) {
      const data = e.data || {};
      if (e.status === 409 && data.row && !data.row.deleted_at && "current" in data) {
        const theirs = data.current ?? "";
        const ok = await uiConfirm(
          `Пока вы правили, ${data.by || "коллега"} изменил(а) эту ячейку на «${theirs || "пусто"}». Заменить вашим значением «${value.trim() || "пусто"}»?`,
          { ok: "Заменить моим", cancel: "Оставить как есть" });
        putRow(data.row);
        if (ok) {
          const cell = main.querySelector(`.tech-in[data-id="${id}"][data-f="${field}"]`) || el;
          cell.value = value;
          return save(cell, theirs);
        }
        paint();
        return;
      }
      toast(e.message, true);
      if (data.row) { putRow(data.row); paint(); }
      else load();
    }
  }

  async function addRow() {
    try {
      const r = await api("/assistant/tech", { method: "POST", body: {} });
      putRow(r.row);
      tech.q = ""; $("tQ").value = "";
      tech.tab = "live";
      if (tech.sort.key !== "id") tech.sort = { key: "id", dir: -1 };
      paint();
      const first = main.querySelector(`.tech-in[data-id="${r.row.id}"]`);
      if (first) { first.focus(); first.closest("tr").scrollIntoView({ block: "nearest" }); }
    } catch (e) { toast(e.message, true); }
  }

  async function removeRow(id) {
    const row = tech.rows.find((r) => r.id === id);
    const name = row && (row.host || row.inv);
    if (!(await uiConfirm(`Удалить строку${name ? ` «${name}»` : ""}? Её можно будет вернуть во вкладке «Удалённые».`, { ok: "Удалить", danger: true }))) return;
    try { putRow((await api(`/assistant/tech/${id}`, { method: "DELETE" })).row); paint(); } catch (e) { toast(e.message, true); }
  }

  async function restoreRow(id) {
    try { putRow((await api(`/assistant/tech/${id}/restore`, { method: "POST" })).row); paint(); toast("Строка возвращена в учёт"); } catch (e) { toast(e.message, true); }
  }

  async function showHistory(id) {
    let list;
    try { list = (await api(`/assistant/tech/${id}/history`)).history; } catch (e) { toast(e.message, true); return; }
    const q = (v) => (v === null || v === "" ? "<i>пусто</i>" : `«${esc(v)}»`);
    const what = (h) => ({
      create: "добавил(а) строку",
      delete: "удалил(а) строку",
      restore: "вернул(а) строку в учёт",
      edit: `<b>${esc(h.field_title)}</b>: ${q(h.old_value)} → ${q(h.new_value)}`,
    })[h.action] || esc(h.action);
    asstModal("История строки", `<div class="tech-hist">${list.map((h) => `
      <div class="tech-hist-row"><div class="as-sub nowrap">${esc(fmtDate(h.at))}</div>
        <div class="tech-hist-who" title="${esc(h.user_name || "")}">${esc(techShortName(h.user_name) || "—")}</div><div>${what(h)}</div></div>`).join("") || `<div class="empty-state">Пусто</div>`}</div>`, { wide: true });
  }

  // ---- Свои столбцы ----

  async function addColumn() {
    const title = await uiPrompt("Название нового столбца. Он появится у всех, справа от «Примечания».", "", { ok: "Добавить", placeholder: "Например: Серийный номер" });
    if (title === null || title === undefined || !String(title).trim()) return;
    try { await api("/assistant/tech/columns", { method: "POST", body: { title } }); tech.rev = null; await load(true); } catch (e) { toast(e.message, true); }
  }

  async function renameColumn(id) {
    const col = tech.columns.find((c) => c.id === id);
    if (!col) return;
    const title = await uiPrompt("Новое название столбца", col.title, { ok: "Переименовать" });
    if (title === null || title === undefined || title.trim() === col.title) return;
    try { await api(`/assistant/tech/columns/${id}`, { method: "PATCH", body: { title } }); await load(true); } catch (e) { toast(e.message, true); }
  }

  async function removeColumn(id) {
    const col = tech.columns.find((c) => c.id === id);
    if (!col) return;
    if (!(await uiConfirm(`Удалить столбец «${col.title}» у всех? Он пропадёт из таблицы и из выгрузки.`, { ok: "Удалить", danger: true }))) return;
    try { await api(`/assistant/tech/columns/${id}`, { method: "DELETE" }); await load(true); } catch (e) { toast(e.message, true); }
  }

  $("tAdd").onclick = addRow;
  $("tCol").onclick = addColumn;
  $("tXlsx").onclick = () => asstDownload("/assistant/tech/export");
  let qTimer = null;
  $("tQ").oninput = () => { clearTimeout(qTimer); qTimer = setTimeout(() => { tech.q = $("tQ").value; if (tech.rows) paint(); }, 150); };

  tech.rev = null;
  await load(true);
  clearViewPoll();
  viewPollHandle = setInterval(() => {
    if (!alive()) { clearViewPoll(); return; }
    if (document.visibilityState === "visible") load(false);
  }, TECH_POLL_MS);
}
