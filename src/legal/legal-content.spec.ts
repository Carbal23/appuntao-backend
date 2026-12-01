import {
  checkLegalFormat,
  legalContentHash,
  legalTitle,
  normalizeLegalContent,
} from './legal-content';

describe('legal-content', () => {
  it('el mismo texto con saltos de Windows o de Linux tiene la misma huella', () => {
    const windows = normalizeLegalContent(
      '\r\n# Título\r\n\r\nTexto.  \r\n\r\n',
    );
    const linux = normalizeLegalContent('# Título\n\nTexto.');
    expect(windows).toBe('# Título\n\nTexto.\n');
    expect(legalContentHash(windows)).toBe(legalContentHash(linux));
    expect(legalContentHash(linux)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('el título es la primera línea "# "; sin ella no hay título', () => {
    expect(legalTitle('# Política de datos\n\nTexto\n')).toBe(
      'Política de datos',
    );
    expect(legalTitle('## 1. Cláusula\n')).toBeNull();
    expect(legalTitle('Texto suelto\n# Título\n')).toBeNull();
  });

  it('un texto con el formato de la app no tiene avisos', () => {
    const text = normalizeLegalContent(
      [
        '# Términos',
        '',
        'Introducción con **negrita**.',
        '',
        '## 1. Objeto',
        '',
        '- Correo: soporte@appuntao.com',
        '- Sitio: https://appuntao.com',
        '',
        '## 2.1 Detalle',
        '',
        'Texto [entre corchetes en minúscula] que no es un dato pendiente.',
      ].join('\n'),
    );
    expect(checkLegalFormat(text)).toEqual([]);
  });

  it('avisa lo que la app no muestra y los datos por completar, con su línea', () => {
    const text = normalizeLegalContent(
      [
        '# Términos',
        '## Sin número',
        '### Subtítulo',
        '| a | b |',
        'Ver [la política](https://appuntao.com).',
        '![logo](logo.png)',
        'Responsable: [RAZÓN SOCIAL], NIT [NIT].',
        '# Otro título',
      ].join('\n'),
    );
    expect(
      checkLegalFormat(text).map((w) => `${w.line}:${w.code}:${w.excerpt}`),
    ).toEqual([
      '2:CLAUSE_WITHOUT_NUMBER:## Sin número',
      '3:UNSUPPORTED_HEADING:### Subtítulo',
      '4:TABLE:| a | b |',
      '5:LINK:Ver [la política](https://appuntao.com).',
      '6:IMAGE:![logo](logo.png)',
      '7:PLACEHOLDER:[RAZÓN SOCIAL]',
      '7:PLACEHOLDER:[NIT]',
      '8:MULTIPLE_TITLES:# Otro título',
    ]);
  });
});
