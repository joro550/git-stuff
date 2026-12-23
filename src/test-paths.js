export function likelyTest(file) {
  return /(^|\/)(__tests__|tests?|specs?)(\/|$)/i.test(file)
    || /(?:^|\/)test_[^/]+\.py$/i.test(file)
    || /(?:^|\/)[^/]+(?:[._-](?:test|tests|spec)|Tests?)\.(?:[cm]?[jt]sx?|py|cs)$/i.test(file);
}
