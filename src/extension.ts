import * as vscode from 'vscode';
import { PbClientManager, registerReadOnlyCacheIndicator } from './client.js';
import { registerPbCommandsAndTasks } from './commands.js';
import { PbTestController } from './testing.js';

let clientManager: PbClientManager | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel('pb');
  context.subscriptions.push(outputChannel);

  let testController: PbTestController | undefined;

  const manager = new PbClientManager(outputChannel, async (command, args, next) => {
    const result = await next(command, args);
    if (
      result !== undefined &&
      (command === 'pb.test' || command === 'pb.test.rule') &&
      testController
    ) {
      await testController.recordCodeLensExecution(command, args, result);
    }
    return result;
  });
  clientManager = manager;
  context.subscriptions.push(manager);

  testController = new PbTestController(outputChannel, () => manager.getClient());
  context.subscriptions.push(testController);

  registerReadOnlyCacheIndicator(context);
  registerPbCommandsAndTasks(context, outputChannel, () => manager.getClient());

  context.subscriptions.push(
    vscode.commands.registerCommand('pb.restartServer', async () => {
      await manager.restart();
    }),
    vscode.workspace.onDidChangeConfiguration(async (ev) => {
      if (
        ev.affectsConfiguration('pb.path') ||
        ev.affectsConfiguration('pb.includePaths') ||
        ev.affectsConfiguration('pb.configPath')
      ) {
        await manager.restart();
      }
    }),
  );

  await manager.start();
}

export async function deactivate(): Promise<void> {
  if (clientManager) {
    await clientManager.stop();
    clientManager = undefined;
  }
}
