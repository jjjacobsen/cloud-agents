export type SkillLocation = { repository: string | null; path: string };
export type Skill = { id: string; name: string; description: string; path: string; problem?: string } & (
  | { type: 'local' }
  | { type: 'snapshot'; url: string }
  | { type: 'linked'; location: SkillLocation }
);
export type SkillRequest =
  | { action: 'list' }
  | { action: 'install'; files: { path: string; data: string }[] }
  | { action: 'github'; url: string }
  | { action: 'link'; location: SkillLocation }
  | { action: 'convert'; location: SkillLocation; name: string }
  | { action: 'update' | 'remove' | 'unlink'; name: string };

const skillActions: readonly SkillRequest['action'][] = ['list', 'install', 'github', 'link', 'convert', 'update', 'remove', 'unlink'];
export function isSkillAction(action: unknown): action is SkillRequest['action'] {
  return skillActions.some(candidate => candidate === action);
}

export type SkillResult = {
  skills: Skill[];
  repositories: { primary: boolean; additional: string[] };
  changed?: string;
  preservedPath?: string;
} | { error: string };
