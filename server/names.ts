export function normalizeName(input: string) {
  const name = input.normalize('NFKC').trim().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
  if (
    name.length < 2 ||
    name.length > 50 ||
    !/^\p{L}[\p{L}\p{M}]*(?:[ '\-][\p{L}\p{M}]+)*$/u.test(name)
  )
    throw new Error(
      'Use your real name: letters, spaces, hyphens and apostrophes only (2–50 characters).',
    );
  const folded = name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const words = folded.split(/[ '\-]/);
  const compact = words.join('');
  const reserved = new Set([
    'admin',
    'administrator',
    'moderator',
    'system',
    'support',
    'root',
    'test',
    'tester',
    'anonymous',
    'unknown',
    'null',
    'undefined',
    'trout',
    'bigtrout',
    'hodl',
    'bitcoin',
    'crypto',
    'guest',
    'user',
    'username',
  ]);
  const banned =
    /^(fuck(?:er|ing)?|shit|asshole|bitch|cunt|nigger|nigga|faggot|penis|dickhead|boobs|poop|fart|deez|nuts)$/;
  if (
    words.some((w) => reserved.has(w) || banned.test(w)) ||
    ['bigtrout', 'ben dover', 'mike hunt', 'hugh jass']
      .map((x) => x.replace(/ /g, ''))
      .includes(compact) ||
    /(.)\1{3}/u.test(compact)
  )
    throw new Error('Please use your real name, without jokes, profanity or account titles.');
  return { name, key: name.toLocaleLowerCase('en-US') };
}
