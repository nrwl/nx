import { convertNxExecutor } from '@nx/devkit/executors';
import fileServer from './file-server.impl';

export default convertNxExecutor(fileServer);
