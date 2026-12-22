import { Task } from '../../config/task-graph';
import { output } from '../../utils/output';

export function formatFlags(
  leftPadding: string,
  flag: string,
  value: any
): string {
  return flag == '_'
    ? `${leftPadding}  ${(value as string[]).join(' ')}`
    : `${leftPadding}  --${flag}=${formatValue(value)}`;
}

function formatValue(value: any) {
  if (Array.isArray(value)) {
    return `[${value.join(',')}]`;
  } else if (typeof value === 'object') {
    return JSON.stringify(value);
  } else {
    return value;
  }
}

export function formatTargetsAndProjects(
  projectNames: string[],
  targets: string[] | undefined,
  tasks: Task[]
) {
  if (!targets) {
    throw new Error('Cannot format a run without targets');
  }
  let targetsText = '';
  let projectsText = '';
  let dependentTasksText = '';

  const dependentTasks = new Set();

  for (const task of tasks) {
    if (
      !projectNames.includes(task.target.project) ||
      !targets.includes(task.target.target)
    ) {
      dependentTasks.add(task);
    }
  }

  if (targets.length === 1) {
    targetsText = `target ${output.bold(targets[0])}`;
  } else {
    targetsText = `targets ${targets.map((t) => output.bold(t)).join(', ')}`;
  }

  if (projectNames.length === 1) {
    projectsText = `project ${projectNames[0]}`;
  } else {
    projectsText = `${projectNames.length} projects`;
  }

  if (dependentTasks.size > 0) {
    dependentTasksText = ` and ${output.bold(dependentTasks.size)} ${
      dependentTasks.size === 1 ? 'task' : 'tasks'
    } ${projectNames.length === 1 ? 'it depends on' : 'they depend on'}`;
  }

  return `${targetsText} for ${projectsText}${dependentTasksText}`;
}
