import type { Mock } from 'vitest';
import { CreateNodesHandoff } from './create-nodes-handoff';
import type { LoadedNxPlugin } from './loaded-nx-plugin';

describe('CreateNodesHandoff', () => {
  function createPlugin(name: string) {
    return {
      name,
      notifyPhaseAborted: vi.fn(),
    } as unknown as LoadedNxPlugin & { notifyPhaseAborted: Mock };
  }

  function results(file: string) {
    return [
      ['plugin', file, { projects: { [file]: { root: file } } }] as const,
    ];
  }

  it('hands over the results and the session when the inputs match', () => {
    const plugin = createPlugin('a');
    const handoff = new CreateNodesHandoff();
    handoff.hold(plugin, ['a/project.json'], '{}', results('a'));

    expect(handoff.take(plugin, ['a/project.json'], '{}')).toEqual(
      results('a')
    );
    handoff.release();

    expect(plugin.notifyPhaseAborted).not.toHaveBeenCalled();
  });

  it('releases the session when the matched files differ', () => {
    const plugin = createPlugin('a');
    const handoff = new CreateNodesHandoff();
    handoff.hold(plugin, ['a/project.json'], '{}', results('a'));

    expect(
      handoff.take(plugin, ['a/project.json', 'b/project.json'], '{}')
    ).toBeUndefined();
    expect(plugin.notifyPhaseAborted).toHaveBeenCalledWith(
      'graph',
      'createNodes'
    );
  });

  it('releases the session when nx.json differs', () => {
    const plugin = createPlugin('a');
    const handoff = new CreateNodesHandoff();
    handoff.hold(plugin, ['a/project.json'], '{}', results('a'));

    expect(
      handoff.take(plugin, ['a/project.json'], '{"plugins":[]}')
    ).toBeUndefined();
    expect(plugin.notifyPhaseAborted).toHaveBeenCalledTimes(1);
  });

  it('releases only the sessions nobody took', () => {
    const taken = createPlugin('taken');
    const left = createPlugin('left');
    const handoff = new CreateNodesHandoff();
    handoff.hold(taken, [], '{}', results('a'));
    handoff.hold(left, [], '{}', results('b'));

    handoff.take(taken, [], '{}');
    handoff.release();
    handoff.release();

    expect(taken.notifyPhaseAborted).not.toHaveBeenCalled();
    expect(left.notifyPhaseAborted).toHaveBeenCalledTimes(1);
  });

  it('gives nothing to a caller that comes after a release', () => {
    const plugin = createPlugin('a');
    const handoff = new CreateNodesHandoff();
    handoff.hold(plugin, [], '{}', results('a'));

    handoff.release();

    expect(handoff.take(plugin, [], '{}')).toBeUndefined();
    expect(plugin.notifyPhaseAborted).toHaveBeenCalledTimes(1);
  });

  it('holds a copy, so merging the original does not change what it hands over', () => {
    const plugin = createPlugin('a');
    const handoff = new CreateNodesHandoff();
    const original = results('a');
    handoff.hold(plugin, [], '{}', original);

    (original[0][2].projects!.a as { tags?: string[] }).tags = ['merged'];

    expect(handoff.take(plugin, [], '{}')).toEqual(results('a'));
  });
});
