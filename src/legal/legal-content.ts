import { createHash } from 'crypto';

/**
 * Reglas del texto de un documento legal. Las usan el backoffice para
 * publicar y revisar, y deben dar lo mismo que `scripts/publish-legal-document.js`
 * (que tiene su propia copia de `normalizeLegalContent` porque es JavaScript
 * plano). Ver docs/modulos/legal.md#dónde-están-los-textos.
 */

/**
 * Saltos de línea `\n`, sin espacios al principio ni al final y con un salto
 * al terminar. Así el mismo texto tiene la misma huella en Windows y en Linux.
 */
export function normalizeLegalContent(content: string): string {
  return content.replace(/\r\n?/g, '\n').trim() + '\n';
}

/** SHA-256 del texto ya normalizado: la prueba de qué se aceptó. */
export function legalContentHash(normalized: string): string {
  return createHash('sha256').update(normalized).digest('hex');
}

export type LegalFormatWarningCode =
  | 'MULTIPLE_TITLES'
  | 'UNSUPPORTED_HEADING'
  | 'TABLE'
  | 'LINK'
  | 'IMAGE'
  | 'CLAUSE_WITHOUT_NUMBER'
  | 'PLACEHOLDER';

export interface LegalFormatWarning {
  code: LegalFormatWarningCode;
  /** Línea del texto normalizado, empezando en 1. */
  line: number;
  message: string;
  /** El fragmento que la causó, recortado. */
  excerpt: string;
}

/** `[RAZÓN SOCIAL]`, `[NIT]`, `[PLAZO A DEFINIR]`: datos que faltan. */
const PLACEHOLDER = /\[[A-ZÁÉÍÓÚÑ][A-ZÁÉÍÓÚÑ0-9 ,.:/_-]*\](?!\()/g;
const LINK = /(?<!!)\[[^\]]+\]\([^)]*\)/;
const IMAGE = /!\[[^\]]*\]\([^)]*\)/;

const excerpt = (text: string) =>
  text.length > 80 ? `${text.slice(0, 77)}...` : text;

/**
 * Lo que la app no sabe mostrar (`parseLegalContent` de la app entiende un
 * Markdown mínimo) y los datos entre corchetes que faltan por llenar. Son
 * avisos: el backoffice los muestra y pide confirmarlos antes de publicar.
 *
 * Que el texto empiece con `# Título` no es un aviso sino un requisito; lo
 * revisa `legalTitle`.
 */
export function checkLegalFormat(normalized: string): LegalFormatWarning[] {
  const warnings: LegalFormatWarning[] = [];
  const lines = normalized.split('\n');
  let titles = 0;

  lines.forEach((raw, index) => {
    const line = index + 1;
    const text = raw.trim();
    const add = (code: LegalFormatWarningCode, message: string, part = text) =>
      warnings.push({ code, line, message, excerpt: excerpt(part) });

    if (/^#\s/.test(text)) {
      titles += 1;
      if (titles > 1) {
        add(
          'MULTIPLE_TITLES',
          'Solo puede haber un título "# " y va al principio',
        );
      }
    } else if (/^#{3,}\s/.test(text)) {
      add(
        'UNSUPPORTED_HEADING',
        'La app no muestra "###": usa "## N. Título" o un párrafo',
      );
    } else if (/^##\s/.test(text) && !/^##\s+\d+(\.\d+)*\.?\s/.test(text)) {
      add(
        'CLAUSE_WITHOUT_NUMBER',
        'Las cláusulas van numeradas ("## 3. Título"): el número es el que se ve en el índice',
      );
    }

    if (/^\|.*\|$/.test(text)) {
      add('TABLE', 'La app no muestra tablas: se verían como texto crudo');
    }
    if (IMAGE.test(text)) {
      add('IMAGE', 'La app no muestra imágenes');
    } else if (LINK.test(text)) {
      add(
        'LINK',
        'La app no muestra enlaces [texto](url): escribe la dirección completa',
      );
    }
    for (const match of text.matchAll(PLACEHOLDER)) {
      add('PLACEHOLDER', `Falta completar ${match[0]}`, match[0]);
    }
  });

  return warnings;
}

/** El texto de la primera línea `# Título`, o `null` si no empieza así. */
export function legalTitle(normalized: string): string | null {
  const first = normalized.split('\n', 1)[0].trim();
  const match = /^#\s+(.+)$/.exec(first);
  return match ? match[1].trim() : null;
}
