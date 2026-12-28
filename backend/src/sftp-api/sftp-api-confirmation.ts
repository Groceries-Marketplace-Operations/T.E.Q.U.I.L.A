import { withGroceryTaskStatusRateLimit } from '../file-integrations/grocery-task-status-limiter';
import { DIDI_BASE, parseJsonKeepingIds, sleep } from '../queue/handlers/didi-food.util';

const CHECK_URL = DIDI_BASE + '/v3/item/item/getGroceryMenuTaskInfo';
const MAX_PASSES = 3;
type Obj = Record<string, unknown>;
const isObject = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

export function readMenuReply(text: string) {
  // Accommodate a space before the colon without ever converting a task ID to Number.
  return parseJsonKeepingIds(text.replace(/"(taskID|taskId|task_id)"\s*:\s*([1-9]\d{9,})(?=\s*[,}])/g, '"$1":"$2"'));
}

// undefined = no ID, null = malformed or contradictory IDs.
export function menuTaskId(reply: Obj): string | undefined | null {
  const ids: string[] = [];
  for (const obj of [reply, reply.data]) {
    if (!isObject(obj)) continue;
    for (const key of ['taskID', 'taskId', 'task_id']) {
      if (!(key in obj)) continue;
      const value = obj[key];
      if (!(typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value)))
        || !/^[1-9]\d{0,19}$/.test(String(value))) return null;
      ids.push(String(value));
    }
  }
  return ids.every(id => id === ids[0]) ? ids[0] : null;
}

export interface MenuTask {
  shop: string;
  taskId: string;
  token: string;
}

interface Confirmation {
  status: 'succeeded' | 'failed' | 'partial_failure' | 'confirmation_pending' | 'unknown';
  taskStatus: number | null;
  issues: number;
  error: string | null;
}

const uncertain: Confirmation = {
  status: 'unknown', taskStatus: null, issues: 0, error: 'No se pudo verificar el resultado del Task ID. No se repitió la carga.',
};
const pending: Confirmation = {
  status: 'confirmation_pending', taskStatus: null, issues: 0, error: 'Task ID pendiente. Verifica el resultado en DiDi antes de repetir la carga.',
};

function issuesIn(operations: unknown) {
  if (operations == null) return 0;
  if (!Array.isArray(operations)) return null;
  let count = 0;
  for (const operation of operations) {
    if (!isObject(operation)) return null;
    for (const list of [operation.failedList, operation.warningList]) {
      if (list == null) continue;
      if (!Array.isArray(list)) return null;
      count += list.length;
    }
  }
  return count;
}

async function check(task: MenuTask, refresh: (shop: string) => Promise<string>): Promise<Confirmation> {
  try {
    const response = await fetch(CHECK_URL, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auth_token: task.token, task_id: task.taskId }),
    });
    const text = await response.text();
    if (response.status === 429) return pending;
    const reply = readMenuReply(text);
    if (!isObject(reply)) return uncertain;
    if (typeof reply.errno !== 'number' && typeof reply.errno !== 'string') return uncertain;
    const errno = String(reply.errno);
    if (errno === '10102') {
      task.token = await refresh(task.shop);
      return uncertain;
    }
    if (errno === '10005' || /task\s*not found/i.test(String(reply.errmsg ?? ''))) return pending;
    if (!response.ok || errno !== '0' || !isObject(reply.data)) return uncertain;
    const remoteId = menuTaskId(reply);
    if (remoteId !== undefined && remoteId !== task.taskId) return uncertain;
    if (reply.data.app_shop_id != null && String(reply.data.app_shop_id) !== task.shop) return uncertain;
    const raw = reply.data.status;
    if ((typeof raw !== 'number' && typeof raw !== 'string') || !/^[0-5]$/.test(String(raw))) return uncertain;
    const taskStatus = Number(raw);
    if ([0, 3, 4].includes(taskStatus)) return { ...pending, taskStatus };
    const issues = issuesIn(reply.data.operationList);
    if (taskStatus === 2) return { status: 'failed', taskStatus, issues: issues ?? 0, error: 'DiDi rechazó el menú al procesar el Task ID.' };
    if (issues === null) return uncertain;
    if (taskStatus === 5 || issues > 0) {
      return { status: 'partial_failure', taskStatus, issues, error: 'DiDi reportó una carga parcial o incidencias en el menú.' };
    }
    return { status: 'succeeded', taskStatus, issues, error: null };
  } catch {
    return uncertain;
  }
}

// Submit every store first. A slow task goes to the back of the queue. Only
// the read-only task query may repeat. All menu tools share the same app lane.
export async function confirmMenuTasks<T extends MenuTask>(
  applicationId: string, tasks: T[], active: () => Promise<void>,
  refresh: (shop: string) => Promise<string>,
  save: (task: T, final: Confirmation, polls: number) => Promise<void>,
) {
  let queue = tasks;
  for (let pass = 1; queue.length && pass <= MAX_PASSES; pass++) {
    if (pass > 1) await sleep(10_000);
    const retry: T[] = [];
    for (const task of queue) {
      const result = await withGroceryTaskStatusRateLimit(async () => {
        await active();
        return check(task, refresh);
      }, applicationId);
      if (pass < MAX_PASSES && (result.status === 'confirmation_pending' || result.status === 'unknown')) {
        retry.push(task);
      } else await save(task, result, pass);
    }
    queue = retry;
  }
}
