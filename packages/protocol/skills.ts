export type Skill = { name: string; description: string; path: string };
export type SkillRequest =
  | { action: 'list' }
  | { action: 'install'; files: { path: string; data: string }[] }
  | { action: 'github'; url: string }
  | { action: 'remove'; name: string };
export type SkillResult = { skills: Skill[] } | { error: string };
