// Test helper: a state machine definition as CloudFormation will create it, ready for aws-local-stepfunctions.
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { StateMachine } from 'aws-local-stepfunctions';
import { addAntraalStacks } from '../lib/app';

export type AslState = {
  Type: string;
  Retry?: Array<{ MaxAttempts: number }>;
  Catch?: unknown[];
  Branches?: AslMachine[];
  ItemProcessor?: AslMachine;
};
export type AslMachine = { StartAt: string; States: Record<string, AslState> };

let template: Template | undefined;

/** The named state machine from AntraalCore, with Lambda ARNs (CloudFormation tokens) replaced by a fake one. */
export function loadDefinition(stateMachineName: string): { resource: { Properties: Record<string, any> }; definition: AslMachine } {
  template ??= Template.fromStack(addAntraalStacks(new App(), { dashboardDir: '/nonexistent-dashboard-build' }).core);
  const resource = Object.values(template.findResources('AWS::StepFunctions::StateMachine')).find(
    (r) => r.Properties.StateMachineName === stateMachineName,
  );
  if (!resource) throw new Error(`No state machine named ${stateMachineName}`);
  const parts = resource.Properties.DefinitionString['Fn::Join'][1] as unknown[];
  const fakeArn = 'arn:aws:lambda:ap-south-1:123456789012:function:Steps';
  return { resource: resource as { Properties: Record<string, any> }, definition: JSON.parse(parts.map((p) => (typeof p === 'string' ? p : fakeArn)).join('')) };
}

/** Every state, including those inside Parallel branches and Map item processors. */
export function allStates(m: AslMachine): Array<[string, AslState]> {
  return Object.entries(m.States).flatMap(([name, s]) => [
    [name, s] as [string, AslState],
    ...(s.Branches ?? []).flatMap(allStates),
    ...(s.ItemProcessor ? allStates(s.ItemProcessor) : []),
  ]);
}

/** Run options that send every Task to `invoke` and skip every Wait and retry pause. */
export function localOverrides(definition: AslMachine, invoke: (payload: unknown) => Promise<unknown>) {
  const states = allStates(definition);
  const tasks = states.filter(([, s]) => s.Type === 'Task').map(([n]) => n);
  const waits = states.filter(([, s]) => s.Type === 'Wait').map(([n]) => n);
  return {
    taskResourceLocalHandlers: Object.fromEntries(
      // Lambda returns JSON: anything that does not survive serialization would not reach the next state.
      tasks.map((n) => [n, async (payload: unknown) => JSON.parse(JSON.stringify(await invoke(payload)))]),
    ),
    waitTimeOverrides: Object.fromEntries(waits.map((n) => [n, 0])),
    retryIntervalOverrides: Object.fromEntries(tasks.map((n) => [n, 0])),
  };
}

/** The definition as a locally runnable state machine (the runner validates it against the ASL spec). */
export function localMachine(definition: AslMachine): StateMachine {
  return new StateMachine(definition as unknown as ConstructorParameters<typeof StateMachine>[0]);
}
