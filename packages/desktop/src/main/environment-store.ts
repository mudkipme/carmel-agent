import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Environment } from "../shared/types.ts";

type StoredState = { environments: Environment[]; activeId?: string };

export class EnvironmentStore {
  private readonly file: string;
  private state: StoredState;

  constructor(file: string) {
    this.file = file;
    this.state = read(file);
  }

  get environments(): readonly Environment[] {
    return this.state.environments;
  }

  get activeId() {
    return this.state.activeId;
  }

  find(id: string) {
    return this.state.environments.find((environment) => environment.id === id);
  }

  add(environment: Environment) {
    this.save({ environments: [...this.environments, environment], activeId: environment.id });
  }

  replace(environment: Environment) {
    this.save({
      ...this.state,
      environments: this.environments.map((e) => (e.id === environment.id ? environment : e)),
    });
  }

  remove(id: string) {
    const environments = this.environments.filter((environment) => environment.id !== id);
    const activeId = this.activeId === id ? environments[0]?.id : this.activeId;
    this.save({ environments, activeId });
  }

  activate(id: string) {
    if (this.activeId !== id) this.save({ ...this.state, activeId: id });
  }

  private save(state: StoredState) {
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temporary, this.file);
    this.state = state;
  }
}

function read(file: string): StoredState {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as StoredState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { environments: [] };
    throw error;
  }
}
