import path from 'node:path';
import type { FileSystemPort } from '../../domain/ports.js';
import { SpecPathResolver } from './SpecPathResolver.js';

const WORKFLOW_DIRECTORY = '.github/workflows';
const SINGLE_FILES = ['.gitlab-ci.yml', '.circleci/config.yml', 'azure-pipelines.yml', 'bitbucket-pipelines.yml', 'Jenkinsfile'];
const MAX_FILES = 50;
const MAX_FILE_BYTES = 256 * 1024;

/** Whether a CI configuration contains the regression command. It is advice only: no decision reads it. */
export type CiReport =
  | { readonly status: 'found'; readonly path: string }
  | { readonly status: 'not-found' }
  | { readonly status: 'no-ci-config' };

type Reader = Pick<FileSystemPort, 'readFileStart' | 'readdir' | 'stat' | 'exists' | 'realpath'>;

/** A regular file of the project. A link to a file outside the project is not a CI configuration of it. */
async function isFile(fileSystem: Reader, projectRoot: string, file: string): Promise<boolean> {
  try {
    await new SpecPathResolver(fileSystem).assertContained(projectRoot, file);
    return (await fileSystem.stat(file)).isFile();
  } catch {
    return false;
  }
}

async function workflowFiles(projectRoot: string, fileSystem: Reader): Promise<string[]> {
  try {
    const directory = path.join(projectRoot, WORKFLOW_DIRECTORY);
    await new SpecPathResolver(fileSystem).assertContained(projectRoot, directory);
    const names = await fileSystem.readdir(directory);
    return names.filter((name) => /\.ya?ml$/.test(name)).sort().map((name) => `${WORKFLOW_DIRECTORY}/${name}`);
  } catch {
    return [];
  }
}

/** The start of the file up to the size limit; a file that cannot be read has no text. */
async function boundedText(fileSystem: Reader, file: string): Promise<string> {
  try {
    return await fileSystem.readFileStart?.(file, MAX_FILE_BYTES) ?? '';
  } catch {
    return '';
  }
}

/** Searches the known CI locations for the command joined with single spaces. It never throws. */
export async function ciReport(projectRoot: string, command: readonly string[] | undefined, fileSystem: Reader): Promise<CiReport> {
  const text = command?.join(' ');
  let files = 0;
  for (const candidate of [...await workflowFiles(projectRoot, fileSystem), ...SINGLE_FILES]) {
    if (files === MAX_FILES) break;
    const file = path.join(projectRoot, candidate);
    if (!await isFile(fileSystem, projectRoot, file)) continue;
    files += 1;
    if (text && (await boundedText(fileSystem, file)).includes(text)) return { status: 'found', path: candidate };
  }
  return { status: files === 0 ? 'no-ci-config' : 'not-found' };
}
