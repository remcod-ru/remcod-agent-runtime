import { createId, defineTool, z } from "@remcod/sdk";

const projects = [
  {
    id: "demo-01",
    name: "Квартира Альфа",
    area: 65,
    status: "Малярные работы",
    progress: 60,
  },
  {
    id: "demo-02",
    name: "Дом Бета",
    area: 120,
    status: "Инженерные сети",
    progress: 35,
  },
];

const projectId = z.enum(["demo-01", "demo-02"]);
const projectSchema = z
  .object({
    id: projectId,
    name: z.string(),
    area: z.number(),
    status: z.string(),
    progress: z.number(),
  })
  .strict();

export function createDemoTools() {
  return [
    defineTool({
      name: "list_projects",
      description: "List fictional construction projects in the sandbox.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.array(projectSchema),
      risk: "read",
      timeoutMs: 1000,
      async execute() {
        return structuredClone(projects);
      },
    }),
    defineTool({
      name: "get_project",
      description: "Read a fictional construction project by demo ID.",
      inputSchema: z.object({ projectId }).strict(),
      outputSchema: projectSchema,
      risk: "read",
      timeoutMs: 1000,
      async execute(input) {
        return structuredClone(
          projects.find((project) => project.id === input.projectId),
        );
      },
    }),
    defineTool({
      name: "calculate_estimate",
      description: "Calculate an indicative RUB estimate with markup.",
      inputSchema: z
        .object({
          area: z.number().positive().max(10000),
          unitPrice: z.number().nonnegative().max(1000000),
          markupPercent: z.number().min(0).max(100),
        })
        .strict(),
      outputSchema: z
        .object({
          currency: z.literal("RUB"),
          base: z.number(),
          markup: z.number(),
          total: z.number(),
        })
        .strict(),
      risk: "read",
      timeoutMs: 1000,
      async execute({ area, unitPrice, markupPercent }) {
        const base = Math.round(area * unitPrice * 100);
        const markup = Math.round((base * markupPercent) / 100);
        return {
          currency: "RUB",
          base: base / 100,
          markup: markup / 100,
          total: (base + markup) / 100,
        };
      },
    }),
    defineTool({
      name: "draft_task",
      description: "Prepare a task draft only; never modify a real project.",
      inputSchema: z
        .object({
          projectId,
          title: z.string().trim().min(1).max(160),
          description: z.string().trim().min(1).max(2000),
        })
        .strict(),
      outputSchema: z
        .object({
          projectId,
          title: z.string(),
          description: z.string(),
          status: z.literal("draft"),
          draftOnly: z.literal(true),
        })
        .strict(),
      risk: "draft",
      timeoutMs: 1000,
      async execute(input) {
        return { ...input, status: "draft", draftOnly: true };
      },
    }),
  ];
}

const scenarios = {
  estimate: {
    title: "Расчёт сметы",
    prompt: "Рассчитай 65 м² по 20 000 ₽/м² с наценкой 12%.",
    tools: [
      {
        name: "calculate_estimate",
        input: { area: 65, unitPrice: 20000, markupPercent: 12 },
      },
    ],
  },
  projects: {
    title: "Обзор проектов",
    prompt: "Покажи список тестовых проектов и состояние квартиры Альфа.",
    tools: [
      { name: "list_projects", input: {} },
      { name: "get_project", input: { projectId: "demo-01" } },
    ],
  },
  task: {
    title: "Черновик задачи",
    prompt: "Подготовь черновик задачи по контролю малярных работ.",
    tools: [
      { name: "get_project", input: { projectId: "demo-01" } },
      {
        name: "draft_task",
        input: {
          projectId: "demo-01",
          title: "Проверить малярные работы",
          description: "Проверить подготовку поверхности и качество отделки.",
        },
      },
    ],
  },
};

export function scenarioInfo() {
  return Object.entries(scenarios).map(([id, value]) => ({
    id,
    title: value.title,
    prompt: value.prompt,
  }));
}

export function demoPrompt(id) {
  return scenarios[id].prompt;
}

/** Deterministic demo, not an LLM; results come from actual tool execution. */
export function createDemoProvider(id) {
  const scenario = scenarios[id];
  let step = 0;
  return {
    id: "demo",
    async generate(request, { signal }) {
      signal.throwIfAborted();
      step += 1;
      const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      if (step === 1) {
        const calls = scenario.tools.map((tool, index) => ({
          ...structuredClone(tool),
          id: createId("ToolCallId", "demo-" + index),
        }));
        return { kind: "tool_calls", calls, usage };
      }
      const results = request.messages.filter(
        (message) => message.role === "tool",
      );
      if (
        step !== 2 ||
        results.length !== scenario.tools.length ||
        results.some((message) => message.content?.error)
      ) {
        throw new Error("DEMO_UNEXPECTED_TOOL_RESULT");
      }
      return {
        kind: "message",
        content: {
          mode: "deterministic-demo",
          scenario: scenario.title,
          results: results.map((message) => message.content),
        },
        usage,
      };
    },
  };
}
