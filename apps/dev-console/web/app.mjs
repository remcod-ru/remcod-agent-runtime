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

function addEvents(items) {
  for (const event of items) {
    const li = document.createElement("li");
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = event.cursor + " · " + event.type;
    const data = document.createElement("pre");
    data.textContent = JSON.stringify(event.data, null, 2);
    details.append(summary, data);
    li.append(details);
    byId("events").append(li);
    events.push(event);
    after = event.cursor;
  }
  byId("event-count").textContent = events.length;
  byId("export").disabled = events.length === 0;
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
