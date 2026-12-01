import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AdminAction, LegalAudience, Prisma } from '@prisma/client';
import type { RequestContext } from 'src/auth-log/auth-log.types';
import {
  checkLegalFormat,
  legalContentHash,
  legalTitle,
  normalizeLegalContent,
} from 'src/legal/legal-content';
import { PrismaService } from 'src/prisma/prisma.service';
import { AdminAuditService } from '../audit/admin-audit.service';
import {
  CancelLegalDocumentDto,
  CheckLegalDocumentDto,
  PublishLegalDocumentDto,
} from './dto/admin-legal.dto';

type Actor = { id: string };

/** Margen para la fecha de vigencia: lo que tarda en llegar la petición. */
const PAST_TOLERANCE_MS = 5 * 60 * 1000;
/** Una versión se puede programar hasta un año adelante. */
const MAX_SCHEDULE_MS = 366 * 24 * 60 * 60 * 1000;

/** Una versión, sin el texto. */
const versionSelect = {
  id: true,
  type: true,
  version: true,
  contentHash: true,
  url: true,
  publishedAt: true,
  createdAt: true,
  createdById: true,
  _count: { select: { consents: true } },
} satisfies Prisma.LegalDocumentSelect;

type VersionRow = Prisma.LegalDocumentGetPayload<{
  select: typeof versionSelect;
}>;

/** `CURRENT`: la que rige hoy. `SCHEDULED`: rige más adelante. */
export type LegalVersionStatus = 'CURRENT' | 'SCHEDULED' | 'PREVIOUS';

/**
 * Documentos legales en el backoffice (etapa 2): ver el catálogo y sus
 * versiones, revisar un texto antes de publicarlo, publicarlo y cancelar una
 * versión programada que todavía no rige. Reemplaza el día a día del script
 * `legal:publish`. Las reglas de qué versión rige y qué se exige siguen en
 * `LegalService`. Ver docs/backoffice/etapa-2.md.
 */
@Injectable()
export class AdminLegalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AdminAuditService,
  ) {}

  /**
   * Cada tipo del catálogo con su versión vigente, las programadas y, si es
   * obligatorio, cuántas de las personas a quienes se les exige ya la
   * aceptaron.
   */
  async kinds() {
    const now = new Date();
    const kinds = await this.prisma.legalDocumentKind.findMany({
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
      include: {
        documents: {
          orderBy: { publishedAt: 'desc' },
          select: versionSelect,
        },
      },
    });
    const people = await this.peopleById(
      kinds.flatMap((k) => k.documents.map((d) => d.createdById)),
    );

    return Promise.all(
      kinds.map(async ({ documents, ...kind }) => {
        const current = documents.find((d) => d.publishedAt <= now) ?? null;
        const scheduled = documents
          .filter((d) => d.publishedAt > now)
          .reverse();
        const adoption =
          current && kind.required && kind.active
            ? await this.adoption(kind.audience, current.id)
            : null;
        return {
          ...kind,
          versionsCount: documents.length,
          current: current && this.toVersion(current, 'CURRENT', people),
          scheduled: scheduled.map((d) =>
            this.toVersion(d, 'SCHEDULED', people),
          ),
          adoption,
        };
      }),
    );
  }

  /** Un tipo con todas sus versiones, de la más nueva a la más vieja. */
  async versions(code: string) {
    const kind = await this.requireKind(code);
    const documents = await this.prisma.legalDocument.findMany({
      where: { type: code },
      orderBy: { publishedAt: 'desc' },
      select: versionSelect,
    });
    const people = await this.peopleById(documents.map((d) => d.createdById));
    const currentId = this.currentId(documents);
    return {
      ...kind,
      versions: documents.map((d) =>
        this.toVersion(d, this.statusOf(d, currentId), people),
      ),
    };
  }

  /** Una versión con su texto y la vigente de su tipo, para comparar. */
  async document(id: string) {
    const document = await this.prisma.legalDocument.findUnique({
      where: { id },
      select: { ...versionSelect, content: true, kind: true },
    });
    if (!document) throw new NotFoundException('No existe ese documento');

    const siblings = await this.prisma.legalDocument.findMany({
      where: { type: document.type },
      orderBy: { publishedAt: 'desc' },
      select: { id: true, version: true, publishedAt: true },
    });
    const currentId = this.currentId(siblings);
    const people = await this.peopleById([document.createdById]);
    const { content, kind, ...row } = document;
    const current = siblings.find((d) => d.id === currentId) ?? null;

    return {
      ...this.toVersion(row, this.statusOf(row, currentId), people),
      content,
      kind,
      current,
    };
  }

  /**
   * Lo mismo que revisa `publish`, sin guardar nada: los errores salen como
   * excepción y los avisos de formato, en la respuesta. Dice también a
   * cuántas personas les quedará pendiente.
   */
  async check(dto: CheckLegalDocumentDto) {
    const analysis = await this.analyze(dto);
    return {
      type: analysis.kind.code,
      kindTitle: analysis.kind.title,
      version: dto.version,
      documentTitle: analysis.documentTitle,
      content: analysis.content,
      contentHash: analysis.contentHash,
      publishedAt: analysis.publishedAt,
      scheduled: analysis.scheduled,
      warnings: analysis.warnings,
      current: analysis.current,
      pendingFor: analysis.pendingFor,
    };
  }

  async publish(
    dto: PublishLegalDocumentDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    const analysis = await this.analyze(dto);
    if (analysis.warnings.length && !dto.acknowledgeWarnings) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'LEGAL_WARNINGS_NOT_ACKNOWLEDGED',
        message:
          'El texto tiene avisos de formato o datos por completar. Revísalos y confirma que se publica igual.',
        warnings: analysis.warnings,
      });
    }

    try {
      const document = await this.prisma.$transaction(async (tx) => {
        const created = await tx.legalDocument.create({
          data: {
            type: analysis.kind.code,
            version: dto.version,
            content: analysis.content,
            contentHash: analysis.contentHash,
            url: dto.url ?? null,
            publishedAt: analysis.publishedAt,
            createdById: actor.id,
          },
          select: versionSelect,
        });
        await this.audit.record(
          {
            action: AdminAction.LEGAL_DOCUMENT_PUBLISHED,
            adminId: actor.id,
            reason: dto.reason,
            meta: {
              documentId: created.id,
              type: created.type,
              version: created.version,
              contentHash: created.contentHash,
              publishedAt: created.publishedAt.toISOString(),
              warnings: analysis.warnings.length,
            },
            context,
          },
          tx,
        );
        return created;
      });
      const people = await this.peopleById([actor.id]);
      return this.toVersion(
        document,
        analysis.scheduled ? 'SCHEDULED' : 'CURRENT',
        people,
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw this.versionTaken(analysis.kind.code, dto.version);
      }
      throw error;
    }
  }

  /**
   * Borra una versión programada que todavía no rige. Nadie la pudo aceptar:
   * la app solo acepta la vigente. El historial guarda su huella.
   */
  async cancel(
    id: string,
    dto: CancelLegalDocumentDto,
    actor: Actor,
    context?: RequestContext,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const document = await tx.legalDocument.findUnique({
        where: { id },
        select: versionSelect,
      });
      if (!document) throw new NotFoundException('No existe ese documento');

      const now = new Date();
      const { count } = await tx.legalDocument.deleteMany({
        where: { id, publishedAt: { gt: now }, consents: { none: {} } },
      });
      if (!count) {
        throw new ConflictException(
          'Esta versión ya rige o ya rigió: no se puede cancelar. Para cambiarla, publica una versión nueva.',
        );
      }

      await this.audit.record(
        {
          action: AdminAction.LEGAL_DOCUMENT_CANCELLED,
          adminId: actor.id,
          reason: dto.reason,
          meta: {
            documentId: document.id,
            type: document.type,
            version: document.version,
            contentHash: document.contentHash,
            publishedAt: document.publishedAt.toISOString(),
          },
          context,
        },
        tx,
      );
      return { message: `Se canceló la versión ${document.version}` };
    });
  }

  /** Lo que publicar exige. Revisar y publicar usan lo mismo. */
  private async analyze(dto: CheckLegalDocumentDto) {
    const kind = await this.prisma.legalDocumentKind.findUnique({
      where: { code: dto.type },
    });
    if (!kind) throw new BadRequestException('Ese tipo de documento no existe');
    if (!kind.active) {
      throw new BadRequestException(
        'Ese tipo de documento está inactivo: no se sirve ni se exige, así que no se publican versiones',
      );
    }

    const content = normalizeLegalContent(dto.content);
    const documentTitle = legalTitle(content);
    if (!documentTitle) {
      throw new BadRequestException(
        'El texto debe empezar con el título en una línea "# Título"',
      );
    }

    const now = Date.now();
    const publishedAt = dto.publishedAt
      ? new Date(dto.publishedAt)
      : new Date();
    if (publishedAt.getTime() < now - PAST_TOLERANCE_MS) {
      throw new BadRequestException(
        'La fecha de vigencia no puede ser en el pasado: quienes ya entraron no aceptaron este texto',
      );
    }
    if (publishedAt.getTime() > now + MAX_SCHEDULE_MS) {
      throw new BadRequestException(
        'La fecha de vigencia puede ser hasta un año adelante',
      );
    }
    // Si quedó dentro del margen, rige desde ahora.
    const effectiveAt =
      publishedAt.getTime() < now ? new Date(now) : publishedAt;

    const contentHash = legalContentHash(content);
    const versions = await this.prisma.legalDocument.findMany({
      where: { type: kind.code },
      orderBy: { publishedAt: 'desc' },
      select: { id: true, version: true, contentHash: true, publishedAt: true },
    });
    if (versions.some((v) => v.version === dto.version)) {
      throw this.versionTaken(kind.code, dto.version);
    }
    const sameText = versions.find((v) => v.contentHash === contentHash);
    if (sameText) {
      throw new ConflictException(
        `El texto es idéntico al de la versión ${sameText.version}. Publicarlo de nuevo pediría aceptarlo otra vez sin que nada cambie.`,
      );
    }

    const currentRow = versions.find((v) => v.publishedAt.getTime() <= now);
    const current = currentRow
      ? {
          id: currentRow.id,
          version: currentRow.version,
          publishedAt: currentRow.publishedAt,
        }
      : null;
    const pendingFor = kind.required
      ? await this.prisma.user.count({
          where: this.eligibleWhere(kind.audience),
        })
      : null;

    return {
      kind,
      content,
      contentHash,
      documentTitle,
      publishedAt: effectiveAt,
      scheduled: effectiveAt.getTime() > now,
      warnings: checkLegalFormat(content),
      current,
      pendingFor,
    };
  }

  /** A quiénes se les exige hoy un documento obligatorio de ese público. */
  private eligibleWhere(audience: LegalAudience): Prisma.UserWhereInput {
    return {
      anonymizedAt: null,
      inactivatedAt: null,
      ...(audience === LegalAudience.BUSINESS_OWNERS
        ? { businesses: { some: { inactivatedAt: null } } }
        : {}),
    };
  }

  private async adoption(audience: LegalAudience, documentId: string) {
    const where = this.eligibleWhere(audience);
    const [eligible, accepted] = await Promise.all([
      this.prisma.user.count({ where }),
      this.prisma.user.count({
        where: { ...where, consents: { some: { documentId } } },
      }),
    ]);
    return { eligible, accepted };
  }

  private async requireKind(code: string) {
    const kind = await this.prisma.legalDocumentKind.findUnique({
      where: { code },
    });
    if (!kind) throw new NotFoundException('No existe ese tipo de documento');
    return kind;
  }

  private versionTaken(type: string, version: string) {
    return new ConflictException(
      `${type} ya tiene una versión ${version}. Una versión publicada no se modifica: usa otro nombre.`,
    );
  }

  /** La que rige hoy: la más reciente con fecha ya cumplida. */
  private currentId(rows: { id: string; publishedAt: Date }[]) {
    const now = new Date();
    return (
      [...rows]
        .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
        .find((d) => d.publishedAt <= now)?.id ?? null
    );
  }

  private statusOf(
    row: { id: string; publishedAt: Date },
    currentId: string | null,
  ): LegalVersionStatus {
    if (row.id === currentId) return 'CURRENT';
    return row.publishedAt > new Date() ? 'SCHEDULED' : 'PREVIOUS';
  }

  private toVersion(
    { _count, createdById, ...row }: VersionRow,
    status: LegalVersionStatus,
    people: Map<string, { id: string; firstName: string; lastName: string }>,
  ) {
    return {
      ...row,
      status,
      consents: _count.consents,
      createdBy: createdById ? (people.get(createdById) ?? null) : null,
    };
  }

  private async peopleById(ids: (string | null)[]) {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (!unique.length) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: unique } },
      select: { id: true, firstName: true, lastName: true },
    });
    return new Map(users.map((u) => [u.id, u]));
  }
}
