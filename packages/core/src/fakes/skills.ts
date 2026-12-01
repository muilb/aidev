import type { Skill, SkillRegistry } from '../skills/types.js';

export class InMemorySkillRegistry implements SkillRegistry {
  constructor(private readonly skills: Skill[] = []) {}

  async list(): Promise<Skill[]> {
    return [...this.skills];
  }

  async get(name: string): Promise<Skill | undefined> {
    return this.skills.find((s) => s.name === name);
  }
}
