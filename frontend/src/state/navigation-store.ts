import { createInitialAppState, navigationReducer } from "./navigation-reducer";
import type { Action, AppState } from "./navigation-types";

export type StateListener = (state: AppState, prevState: AppState, action: Action) => void;

export interface NavigationStore {
  getState(): AppState;
  dispatch(action: Action): AppState;
  subscribe(listener: StateListener): () => void;
}

export function createNavigationStore(initialState: AppState = createInitialAppState()): NavigationStore {
  let currentState = initialState;
  const listeners = new Set<StateListener>();

  return {
    getState(): AppState {
      return currentState;
    },

    dispatch(action: Action): AppState {
      const prevState = currentState;
      const nextState = navigationReducer(prevState, action);
      if (nextState !== prevState) {
        currentState = nextState;
        for (const listener of listeners) {
          listener(currentState, prevState, action);
        }
      }
      return currentState;
    },

    subscribe(listener: StateListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
