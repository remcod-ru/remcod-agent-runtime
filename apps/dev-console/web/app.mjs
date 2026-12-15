import {
  formatTraceDuration,
  summarizeTrace,
  traceEventLabel,
  traceEventMatches,
} from "./trace-inspection.mjs";

const byId = (id) => document.getElementById(id);
const mode = byId("mode");
const scenario = byId("scenario");
const start = byId("start");
const cancel = byId("cancel");
let config;
let selected = null;
let generation = 0;
let events = [];
let after = 0;
let timer;
let starting = false;

function errorMessage(error) {
  byId("error").textContent =
    error instanceof Error ? error.message : String(error);
}

async function request(path, body) {
  const options =
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        };
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.error ?? "HTTP_" + response.status);
    error.status = response.status;
    throw error;
  }
  return data;
}

function updateMode() {
  const demo = mode.value === "demo";
  byId("demo-fields").hidden = !demo;
  byId("live-fields").hidden = demo;
  const item = config.scenarios.find((value) => value.id === scenario.value);
  byId("demo-prompt").textContent = item?.prompt ?? "";
}

const states = {
  running: "В работе",
  completed: "Завершён",
  failed: "Ошибка",
  cancelled: "Остановлен",
};

function showRun(run) {
  byId("status").textContent =
    run.status === "running" && run.cancellationRequested
      ? "Останавливается"
      : (states[run.status] ?? run.status);
  byId("question").textContent = run.prompt;
  const value = run.error ?? run.output;
  let formatted = "—";
  if (typeof value === "string") formatted = value;
  else if (value !== null) formatted = JSON.stringify(value, null, 2);
  byId("output").textContent = formatted;
  byId("input-tokens").textContent = run.usage?.inputTokens ?? "—";
  byId("output-tokens").textContent = run.usage?.outputTokens ?? "—";
  cancel.disabled = run.status !== "running" || run.cancellationRequested;
  byId("export-eve").disabled =
    run.mode !== "demo" || run.status !== "completed";
}

const inspectionKinds = {
  model: "Модель",
  tool: "Инструмент",
  compaction: "Сжатие контекста",
};

function renderInspection() {
  const snapshot = summarizeTrace(events);
  const { counts, integrity, steps } = snapshot;
  byId("trace-steps").textContent = counts.steps;
  byId("trace-models").textContent = counts.modelCalls;
  byId("trace-tools").textContent = counts.toolCalls;
  byId("trace-errors").textContent = counts.errorEvents;
  byId("trace-duration").textContent = formatTraceDuration(snapshot.elapsedMs);
  byId("trace-integrity").textContent = integrity.valid
    ? "Проверено событий: " + integrity.cursor
    : "Нарушение журнала: " + integrity.error;
  byId("trace-usage").textContent =
    counts.observedInputTokens + " / " + counts.observedOutputTokens;
  byId("export-inspection").disabled = events.length === 0 || !integrity.valid;
  const list = byId("trace-timeline");
  list.replaceChildren();
  for (const [index, step] of steps.entries()) {
    const item = document.createElement("li");
    item.className = "trace-step";
    const number = document.createElement("span");
    number.className = "trace-step-index";
    number.textContent = String(index + 1);
    const content = document.createElement("div");
    content.className = "trace-step-info";
    const title = document.createElement("strong");
    title.textContent = step.label || step.kind;
    const metadata = document.createElement("small");
    const parts = [inspectionKinds[step.kind] ?? step.kind];
    if (step.modelAttempts > 0) {
      parts.push("Попытки: " + step.modelAttempts);
      parts.push("Токены: " + step.inputTokens + " / " + step.outputTokens);
    }
    if (step.durationMs !== null) {
      parts.push(formatTraceDuration(step.durationMs));
    }
    metadata.textContent = parts.join(" · ");
    content.append(title, metadata);
    const status = document.createElement("span");
    status.className = "trace-step-status";
    status.dataset.status = step.status;
    status.textContent = states[step.status] ?? step.status;
    item.append(number, content, status);
    list.append(item);
  }
  byId("trace-empty").hidden = steps.length > 0;
}

function applyEventFilters() {
  const filter = byId("event-filter").value;
  const search = byId("event-search").value;
  const items = byId("events").children;
  let visible = 0;
  for (const [index, event] of events.entries()) {
    const matched = traceEventMatches(event, filter, search);
    items[index].hidden = !matched;
    if (matched) visible += 1;
  }
  byId("event-visible").textContent = visible + " из " + events.length;
}

function setRawPayloads(enabled) {
  const items = byId("events").children;
  for (const [index, event] of events.entries()) {
    const item = items[index];
    const previous = item.querySelector("details");
    if (!enabled) {
      if (previous) previous.remove();
      continue;
    }
    if (previous) continue;
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Исходные данные";
    const data = document.createElement("pre");
    data.textContent = JSON.stringify(event.data, null, 2);
    details.append(summary, data);
    item.append(details);
  }
}

function addEvents(items) {
  if (!items.length) return;
  for (const event of items) {
    const li = document.createElement("li");
    const label = document.createElement("div");
    label.className = "event-title";
    label.textContent = event.cursor + " · " + traceEventLabel(event);
    li.append(label);
    byId("events").append(li);
    events.push(event);
    after = event.cursor;
  }
  byId("event-count").textContent = events.length;
  byId("export").disabled = events.length === 0;
  setRawPayloads(byId("raw-payloads").checked);
  applyEventFilters();
  renderInspection();
}

async function updateHistory() {
  const runs = await request("/api/runs");
  const history = byId("history");
  history.replaceChildren();
  for (const run of runs) {
    const button = document.createElement("button");
    button.type = "button";
    const status = states[run.status] ?? run.status;
    button.textContent = status + " · " + run.prompt;
    button.title = run.prompt;
    if (run.id === selected) button.setAttribute("aria-current", "true");
    button.addEventListener("click", () => selectRun(run.id));
    history.append(button);
  }
  start.disabled = starting || runs.some((run) => run.status === "running");
  return runs;
}

async function refresh(ticket, id) {
  try {
    const page = await request("/api/runs/" + id + "?after=" + after);
    if (generation !== ticket) return;
    showRun(page.run);
    addEvents(page.events);
    const runs = await updateHistory();
    if (generation !== ticket) return;
    const active = runs.some((run) => run.status === "running");
    if (page.nextCursor !== null || page.run.status === "running" || active) {
      timer = setTimeout(() => refresh(ticket, id), 350);
    }
  } catch (error) {
    if (generation !== ticket) return;
    errorMessage(error);
    if (error.status === 404) {
      const runs = await updateHistory().catch(() => []);
      if (generation === ticket && runs.length) selectRun(runs[0].id);
      return;
    }
    timer = setTimeout(() => refresh(ticket, id), 1500);
  }
}

function selectRun(id) {
  clearTimeout(timer);
  selected = id;
  after = 0;
  events = [];
  byId("events").replaceChildren();
  byId("event-count").textContent = "0";
  byId("raw-payloads").checked = false;
  applyEventFilters();
  renderInspection();
  byId("export").disabled = true;
  byId("export-eve").disabled = true;
  byId("output").textContent = "—";
  byId("question").textContent = "Загрузка…";
  byId("status").textContent = "Загрузка";
  byId("input-tokens").textContent = "—";
  byId("output-tokens").textContent = "—";
  cancel.disabled = true;
  void refresh(++generation, id);
}

byId("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (starting) return;
  starting = true;
  start.disabled = true;
  byId("error").textContent = "";
  try {
    const body =
      mode.value === "demo"
        ? { mode: "demo", scenario: scenario.value }
        : { mode: "openai", prompt: byId("prompt").value };
    const run = await request("/api/runs", body);
    selectRun(run.id);
  } catch (error) {
    errorMessage(error);
  } finally {
    starting = false;
    await updateHistory().catch(errorMessage);
  }
});

cancel.addEventListener("click", async () => {
  if (!selected) return;
  const id = selected;
  cancel.disabled = true;
  try {
    const result = await request("/api/runs/" + id + "/cancel", {});
    if (selected === id) showRun(result);
  } catch (error) {
    errorMessage(error);
  }
});

byId("event-filter").addEventListener("change", applyEventFilters);
byId("event-search").addEventListener("input", applyEventFilters);
byId("raw-payloads").addEventListener("change", () => {
  setRawPayloads(byId("raw-payloads").checked);
});

byId("export-inspection").addEventListener("click", () => {
  const snapshot = summarizeTrace(events);
  if (!snapshot.integrity.valid) return;
  const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "remcod-run-inspection.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

byId("export").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(events, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "remcod-run-" + selected + ".json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

byId("export-eve").addEventListener("click", async () => {
  if (!selected) return;
  const id = selected;
  try {
    const response = await fetch("/api/runs/" + id + "/eve-replay");
    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error ?? "REPLAY_FAILED");
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "remcod-eve-fixture.ndjson";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    errorMessage(error);
  }
});

try {
  renderInspection();
  applyEventFilters();
  config = await request("/api/config");
  mode.options[1].disabled = !config.liveEnabled;
  byId("config").textContent = config.liveEnabled
    ? "Модель: " + config.model + ". Запросы к API тарифицируются отдельно."
    : "Настройте окружение сервера для OpenAI. Демо доступно сразу.";
  for (const item of config.scenarios) {
    const option = document.createElement("option");
    option.value = item.id;
    option.textContent = item.title;
    scenario.append(option);
  }
  for (const name of config.tools) {
    const code = document.createElement("code");
    code.textContent = name;
    byId("tools").append(code);
  }
  mode.addEventListener("change", updateMode);
  scenario.addEventListener("change", updateMode);
  updateMode();
  const runs = await updateHistory();
  if (runs.length) selectRun(runs[0].id);
} catch (error) {
  errorMessage(error);
}
