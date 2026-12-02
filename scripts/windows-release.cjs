const { execFileSync } = require('node:child_process');
const { join } = require('node:path');

function powershell(command, env) {
  const executable = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const childEnv = { ...process.env, ...env };
  // Rebuild the Windows PowerShell module path when npm was started from PowerShell 7.
  delete childEnv.PSModulePath;
  return execFileSync(executable, [
    '-NoProfile', '-NonInteractive', '-Command',
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; " + command,
  ], {
    env: childEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  }).trim();
}

function requireEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Defina ${name} para assinar a release do Only.`);
  return value;
}

function getSigningOptions() {
  if (process.env.ONLY_WINDOWS_SIGNING_PROVIDER === 'azure') {
    requireEnv('AZURE_TENANT_ID');
    requireEnv('AZURE_CLIENT_ID');
    requireEnv('AZURE_CLIENT_SECRET');
    return {
      azureSignOptions: {
        endpoint: requireEnv('ONLY_AZURE_SIGNING_ENDPOINT'),
        codeSigningAccountName: requireEnv('ONLY_AZURE_SIGNING_ACCOUNT'),
        certificateProfileName: requireEnv('ONLY_AZURE_SIGNING_PROFILE'),
        publisherName: requireEnv('ONLY_WINDOWS_SIGNING_PUBLISHER'),
      },
    };
  }

  const certificateSha1 = requireEnv('ONLY_WINDOWS_CERT_THUMBPRINT').replace(/\s/g, '').toUpperCase();
  if (!/^[A-F0-9]{40}$/.test(certificateSha1)) {
    throw new Error('ONLY_WINDOWS_CERT_THUMBPRINT deve conter o thumbprint do certificado de assinatura.');
  }

  const publisherName = powershell(`
    $cert = Get-ChildItem -Recurse Cert: -CodeSigningCert |
      Where-Object { $_.Thumbprint -eq $env:ONLY_WINDOWS_CERT_THUMBPRINT -and $_.HasPrivateKey } |
      Select-Object -First 1
    if (!$cert) { throw 'Certificado de assinatura com chave privada indisponível no Windows.' }
    if ($cert.Subject -eq $cert.Issuer) { throw 'Use um certificado de assinatura de código emitido por uma autoridade pública.' }
    $now = Get-Date
    if ($now -lt $cert.NotBefore -or $now -gt $cert.NotAfter) { throw 'O certificado de assinatura está fora da validade.' }
    $cert.Subject
  `, { ONLY_WINDOWS_CERT_THUMBPRINT: certificateSha1 });

  return { signtoolOptions: { certificateSha1, publisherName, signingHashAlgorithms: ['sha256'] } };
}

module.exports = () => {
  if (process.platform !== 'win32') throw new Error('Gere a release assinada em um computador Windows.');
  const signingOptions = getSigningOptions();
  const publisherName = (signingOptions.azureSignOptions ?? signingOptions.signtoolOptions).publisherName;

  function verifySignature(file) {
    powershell(`
      $signature = Get-AuthenticodeSignature -LiteralPath $env:ONLY_WINDOWS_SIGNED_FILE
      if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode') {
        throw "Assinatura Authenticode inválida em $($env:ONLY_WINDOWS_SIGNED_FILE) ($($signature.Status))."
      }
      if ($signature.SignerCertificate.Subject -cne $env:ONLY_WINDOWS_SIGNING_PUBLISHER) {
        throw "Editor inesperado em $($env:ONLY_WINDOWS_SIGNED_FILE)."
      }
      if (!$signature.TimeStamperCertificate) {
        throw "Carimbo de tempo ausente em $($env:ONLY_WINDOWS_SIGNED_FILE)."
      }
    `, { ONLY_WINDOWS_SIGNING_PUBLISHER: publisherName, ONLY_WINDOWS_SIGNED_FILE: file });
  }

  return {
    extends: './electron-builder.yml',
    forceCodeSigning: true,
    win: {
      ...signingOptions,
      verifyUpdateCodeSignature: true,
      signExts: ['.dll', '.node'],
    },
    publish: { releaseType: 'draft' },
    afterSign: ({ appOutDir, packager }) => {
      verifySignature(join(appOutDir, `${packager.appInfo.productFilename}.exe`));
    },
    artifactBuildCompleted: ({ file }) => {
      if (file?.endsWith('.exe')) verifySignature(file);
    },
  };
};
