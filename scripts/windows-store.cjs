function requireIdentity(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Defina ${name} com a identidade do produto no Partner Center.`);
  return value;
}

module.exports = () => ({
  extends: './electron-builder.yml',
  directories: { output: 'release/store' },
  publish: null,
  protocols: [{ name: 'Convite do Only', schemes: ['only'] }],
  appx: {
    artifactName: '${productName}-${version}-store.${ext}',
    applicationId: 'Only',
    identityName: requireIdentity('ONLY_STORE_IDENTITY_NAME'),
    publisher: requireIdentity('ONLY_STORE_PUBLISHER'),
    publisherDisplayName: requireIdentity('ONLY_STORE_PUBLISHER_DISPLAY_NAME'),
    displayName: process.env.ONLY_STORE_DISPLAY_NAME?.trim() || 'Only',
    languages: ['pt-BR'],
  },
});
