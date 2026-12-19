import type Actor from '../World/Actor'
import type NetworkedEntityState from './NetworkedEntityState'

/** Makes the state named `stateName` for `entity`. `previousState` is the one it replaces at that place in the stack */
export type StateFactory<TEntity extends Actor = Actor> = (entity: TEntity, previousState?: NetworkedEntityState) => NetworkedEntityState

/**
 * Compare the incoming state from the server with what is on the current entity.
 */
export function syncStateStack<TEntity extends Actor & { state: NetworkedEntityState[] }>(
  entity: TEntity,
  networkStates: { stateName: string }[],
  factories: Record<string, StateFactory<TEntity>>,
) {
  let i = 0

  while (i < networkStates.length) {
    const desired = networkStates[i].stateName
    const current = entity.state[i]

    if (!current || current.stateName !== desired) {
      // Capture the state at index i before removing (for the factory)
      const stateBeingReplaced = entity.state[i]

      // Remove all states from index i onwards (they don't match)
      while (entity.state.length > i) {
        entity.state.at(-1)!.leave()
      }

      // Get the previous state (if any) for suspending
      const prevState = entity.state.at(-1)
      // Suspend the previous state when adding a new state on top
      prevState?.suspend()

      const factory = factories[desired]

      if (factory) {
        // Pass the state being replaced to the factory (e.g., one state depends on results from the last)
        const newState = factory(entity, stateBeingReplaced)
        entity.state.push(newState)
      }
    }

    i++
  }

  // Remove any extra states beyond what the server has
  while (entity.state.length > networkStates.length) {
    entity.state.at(-1)!.leave()
  }
}
