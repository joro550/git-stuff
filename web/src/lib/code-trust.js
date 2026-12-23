const trustedRepositories = new Set();

export function isCodeTrusted(repo) {
  return !!repo && trustedRepositories.has(repo);
}

export function trustCode(repo) {
  if (repo) trustedRepositories.add(repo);
}
