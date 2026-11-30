import { required, taskSpec } from './model.js';
import type { TaskSpec } from './model.js';

type PlanInput = TaskSpec & {after: string[]};

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('Planner returned an empty response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 131_072) throw new Error('Planner response exceeded 128 KiB');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value)) throw new Error(`Expected ${name} object`);
  return value as Record<string, unknown>;
}

export async function propose(input: unknown, env = process.env, shutdown?: AbortSignal): Promise<PlanInput[]> {
  const goal = record(input, 'goal');
  const projectId = required(goal.projectId, 'project ID', 128);
  const title = required(goal.goal, 'goal title', 1024);
  const brief = required(goal.brief, 'goal brief', 8000);
  if (!Array.isArray(goal.artifacts) || !goal.artifacts.length || goal.artifacts.length > 20) {
    throw new Error('Expected 1–20 artifacts with fixed evidence criteria');
  }
  const artifacts = new Map<string, TaskSpec>();
  for (const raw of goal.artifacts) {
    const artifact = record(raw, 'artifact');
    const spec = taskSpec({...artifact, projectId, goal: title, prompt: 'pending planner output'});
    if (artifacts.has(spec.id) || [...artifacts.values()].some(item => item.evidencePath === spec.evidencePath)) {
      throw new Error('Goal artifacts must have unique IDs and evidence paths');
    }
    artifacts.set(spec.id, spec);
  }

  const endpoint = new URL(required(env.PERPETUAL_PLANNER_URL, 'PERPETUAL_PLANNER_URL'));
  const local = ['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname);
  if (!(endpoint.protocol === 'https:' || local && endpoint.protocol === 'http:') ||
      endpoint.username || endpoint.password || endpoint.hash || endpoint.search) {
    throw new Error('Planner requires an HTTPS or loopback HTTP API endpoint without embedded credentials');
  }
  const model = required(env.PERPETUAL_PLANNER_MODEL, 'PERPETUAL_PLANNER_MODEL', 128);
  const key = env.PERPETUAL_PLANNER_API_KEY;
  if (!local && !key) throw new Error('PERPETUAL_PLANNER_API_KEY is required for a remote planner');
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: shutdown ? AbortSignal.any([shutdown, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    headers: {'content-type': 'application/json', ...(key ? {authorization: 'Bearer ' + key} : {})},
    body: JSON.stringify({
      model,
      messages: [
        {role: 'system', content: 'Propose an ordered task plan. Return JSON with a tasks array. For each supplied artifact, return exactly one object with id, prompt and after (array of prerequisite ids). Prerequisites must appear earlier in the array. Your output is a proposal only. Do not request credentials, publication, or operations outside the workspace.'},
        {role: 'user', content: JSON.stringify({goal: title, brief, previousOutcome: goal.previousOutcome, artifacts: [...artifacts.values()].map(
          ({id, evidencePath, expectedSha256}) => ({id, evidencePath, expectedSha256}))})},
      ],
      response_format: {type: 'json_object'},
      max_tokens: 4096,
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Planner HTTP status ${response.status}`);
  }
  const payload = record(await boundedJson(response), 'planner response');
  if (!Array.isArray(payload.choices) || !payload.choices.length) throw new Error('Planner response missing choices');
  const choice = record(payload.choices[0], 'choice');
  const message = record(choice.message, 'message');
  const plan = record(JSON.parse(required(message.content, 'planner JSON', 100_000)), 'plan');
  if (!Array.isArray(plan.tasks) || plan.tasks.length !== artifacts.size) throw new Error('Plan must cover all specified artifacts');

  const seen = new Set<string>();
  return plan.tasks.map(raw => {
    const task = record(raw, 'planned task');
    const id = required(task.id, 'planned task ID', 128);
    const spec = artifacts.get(id);
    if (!spec || seen.has(id)) throw new Error('Planner returned an unknown or duplicate artifact ID');
    if (!Array.isArray(task.after) || task.after.some(id => typeof id !== 'string' || !seen.has(id))) {
      throw new Error('Planner prerequisites must precede their dependents');
    }
    seen.add(id);
    return {...spec, prompt: required(task.prompt, 'planned prompt', 16000), after: [...new Set<string>(task.after)]};
  });
}
