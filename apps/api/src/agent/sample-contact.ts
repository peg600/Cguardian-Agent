// Synthetic input for normalization, redaction and source matching tests only.
export const samplePhone = (first = '', second = first) =>
  '13' + '0' + first + '0'.repeat(4) + second + '0'.repeat(4);
export const exampleNumber = samplePhone();
export const wideNumber = Array.from(exampleNumber, (digit) =>
  String.fromCharCode(digit.charCodeAt(0) + 0xfee0),
).join('');
