const COMPUTER_USE_APP_ALIASES: Record<string, string[]> = {
  notepad: ['notepad', 'notepad.exe', '记事本'],
};

const COMPUTER_USE_APP_CANONICAL = new Map<string, string>();

for (const [canonical, aliases] of Object.entries(COMPUTER_USE_APP_ALIASES)) {
  for (const alias of aliases) {
    COMPUTER_USE_APP_CANONICAL.set(normalizeAliasKey(alias), canonical);
  }
}

export function canonicalComputerUseAppTarget(target: string): string {
  const trimmed = target.trim();
  return COMPUTER_USE_APP_CANONICAL.get(normalizeAliasKey(trimmed)) ?? trimmed;
}

export function computerUseApprovalSubject(
  action: string,
  target: string,
  deviceId?: string,
): string {
  return `computer_use ${action} ${devicePrefix(deviceId)}${canonicalComputerUseAppTarget(target)}`;
}

export function computerUseApprovalSubjectCandidates(
  action: string,
  target: string,
  deviceId?: string,
): string[] {
  const trimmed = target.trim();
  const canonical = canonicalComputerUseAppTarget(trimmed);
  const aliases = COMPUTER_USE_APP_ALIASES[canonical] ?? [canonical];
  const prefix = devicePrefix(deviceId);
  const candidates = [trimmed, canonical, ...aliases]
    .map((alias) => `computer_use ${action} ${prefix}${alias}`)
    .filter((subject, index, all) => all.indexOf(subject) === index);

  return candidates;
}

function devicePrefix(deviceId: string | undefined): string {
  const trimmed = deviceId?.trim();
  return trimmed ? `${trimmed}:` : '';
}

function normalizeAliasKey(value: string): string {
  return value.trim().toLowerCase();
}
