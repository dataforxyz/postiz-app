import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { SaveMediaInformationDto } from '@gitroom/nestjs-libraries/dtos/media/save.media.information.dto';
import { DELETED_DATE } from '@gitroom/nestjs-libraries/services/make.is';

// These references need both the file and its Media row. The deleting user's
// own picture and agency logo are disconnected in the account transaction.
export function mediaWithSurvivingReferences(
  org: string
): Prisma.MediaWhereInput {
  return {
    OR: [
      { userPicture: { some: { deletedAt: null } } },
      { agencies: { some: { deletedAt: null, user: { deletedAt: null } } } },
      {
        oauthApps: {
          some: {
            deletedAt: null,
            OR: [{ organizationId: null }, { organizationId: { not: org } }],
          },
        },
      },
    ],
  };
}

// A trailing slash on the bucket URL produced both forms for the same key.
export function storageLinks(path: string) {
  const separator = path.lastIndexOf('/');
  const name = path.slice(separator + 1);
  const base = path.slice(0, separator).replace(/\/+$/, '');
  return [`${base}/${name}`, `${base}//${name}`];
}

function postFiles(value: string | null, settings = false): string[] {
  try {
    const parsed = JSON.parse(value || '[]');
    // Covers and custom thumbnails are MediaDto values on the settings
    // object. The attachment list is stored separately in Post.image.
    const attachments = settings
      ? Object.values(parsed || {}).filter((item) => typeof item === 'object')
      : parsed;
    return [attachments]
      .flat()
      .flatMap((file) =>
        typeof file === 'string'
          ? [file]
          : [file?.path, file?.thumbnail, file?.url]
      )
      .filter((path): path is string => typeof path === 'string');
  } catch {
    return [];
  }
}

@Injectable()
export class MediaRepository {
  constructor(
    private _media: PrismaRepository<'media'>,
    private _posts: PrismaRepository<'post'>,
    private _integration: PrismaRepository<'integration'>
  ) {}

  saveFile(
    org: string,
    fileName: string,
    filePath: string,
    originalName?: string
  ) {
    return this._media.model.media.create({
      data: {
        organization: {
          connect: {
            id: org,
          },
        },
        name: fileName,
        path: filePath,
        originalName: originalName || null,
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        status: true,
      },
    });
  }

  // Keep the ownership record in the account deletion transaction. A failed
  // deletion must leave the original channel and media records intact.
  hiddenFileWrite(org: string, filePath: string) {
    return this._media.model.media.create({
      data: {
        organization: { connect: { id: org } },
        name: filePath.split('/').pop()!,
        path: filePath,
        deletedAt: new Date(),
      },
      select: { id: true },
    });
  }

  // A stored file that never shows in the media library (a thumbnail, a channel
  // picture): the row, deleted from the start, only says whose file it is, so it
  // is removed with the account. Never throws, the file itself is already in use
  async saveHiddenFile(org: string, filePath: string) {
    try {
      await this.hiddenFileWrite(org, filePath);
    } catch (err) {
      console.error(`Could not save the owner of ${filePath}:`, err);
    }
  }

  // The files of a deleted organization are removed once, one that is written
  // later has to be removed by whoever wrote it
  async isAccountDeleted(id: string) {
    return !!(await this._media.model.media.findFirst({
      where: { id, organization: { deletedAt: { not: null } } },
      select: { id: true },
    }));
  }

  startProcessing(org: string, id: string) {
    return this._media.model.media.update({
      where: { id, organizationId: org },
      data: { status: 'processing', processingError: null },
      select: { id: true, status: true },
    });
  }

  finishProcessing(
    org: string,
    id: string,
    data: { name?: string; path?: string; fileSize?: number; error?: string }
  ) {
    return this._media.model.media.update({
      where: { id, organizationId: org },
      data: {
        ...(data.name ? { name: data.name } : {}),
        ...(data.path ? { path: data.path } : {}),
        ...(data.fileSize ? { fileSize: data.fileSize } : {}),
        status: data.error ? 'failed' : 'ready',
        processingError: data.error || null,
      },
      select: { id: true, status: true },
    });
  }

  getMediaStatus(org: string, id: string) {
    return this._media.model.media.findFirst({
      where: {
        id,
        organizationId: org,
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        status: true,
        processingError: true,
      },
    });
  }

  getMediaByPath(org: string, path: string) {
    return this._media.model.media.findFirst({
      where: {
        organizationId: org,
        path,
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        status: true,
      },
    });
  }

  getMediaById(id: string) {
    return this._media.model.media.findUnique({
      where: {
        id,
      },
    });
  }

  deleteMedia(org: string, id: string) {
    return this._media.model.media.update({
      where: {
        id,
        organizationId: org,
      },
      data: {
        deletedAt: new Date(),
      },
    });
  }

  // Only for an organization that was deleted, files removed from the library
  // included: their files are still in the storage
  getDeletedOrganizationMedia(org: string, cursor?: string) {
    return this._media.model.media.findMany({
      where: {
        organizationId: org,
        organization: { deletedAt: { not: null } },
        NOT: mediaWithSurvivingReferences(org),
        // the overwritten ones have no file anymore
        createdAt: { gt: DELETED_DATE },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: 500,
      select: { id: true, path: true, thumbnail: true },
    });
  }

  getDeletedOrganizationPostImages(org: string, cursor?: string) {
    return this._posts.model.post.findMany({
      where: {
        organizationId: org,
        organization: { deletedAt: { not: null } },
        image: { contains: 'http' },
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      orderBy: { id: 'asc' },
      take: 1000,
      select: { id: true, image: true },
    });
  }

  getOrganizationMediaPaths(org: string, ids: string[]) {
    return this._media.model.media.findMany({
      where: { id: { in: ids }, organizationId: org },
      select: { id: true, path: true },
    });
  }

  getOrganizationMediaByPaths(org: string, paths: string[]) {
    return this._media.model.media.findMany({
      where: { organizationId: org, path: { in: paths } },
      select: { path: true },
    });
  }

  // These columns have no path index. Bound both the search predicates and
  // result pages, dropping matches as we go (one URL can be in many posts).
  async getPathsOfOthers(org: string, paths: string[]) {
    const shared = new Set<string>();
    const candidates = [...new Set(paths)];
    const page = { orderBy: { id: 'asc' as const }, take: 100 };
    const batchSize = 128;
    for (let i = 0; i < candidates.length; i += batchSize) {
      const pending = new Set(candidates.slice(i, i + batchSize));
      const scan = async <T extends { id: string }>(
        read: (links: string[], after?: string) => Promise<T[]>,
        links: (row: T) => (string | null)[]
      ) => {
        let after: string | undefined;
        while (pending.size) {
          const rows = await read([...pending], after);
          for (const path of rows.flatMap(links)) {
            if (path && pending.delete(path)) {
              shared.add(path);
              // Both URL forms use the same filename search. Once either
              // matches, skip the other even for a frequently reused image.
              for (const variant of storageLinks(path)) pending.delete(variant);
            }
          }
          if (rows.length < page.take) {
            break;
          }
          after = rows[rows.length - 1].id;
        }
      };

      await scan(
        (links, after) =>
          this._media.model.media.findMany({
            ...page,
            where: {
              ...(after ? { id: { gt: after } } : {}),
              OR: [
                { organizationId: { not: org } },
                mediaWithSurvivingReferences(org),
              ],
              AND: {
                OR: [{ path: { in: links } }, { thumbnail: { in: links } }],
              },
            },
            select: { id: true, path: true, thumbnail: true },
          }),
        (media) => [media.path, media.thumbnail]
      );
      await scan(
        (links, after) =>
          this._integration.model.integration.findMany({
            ...page,
            where: {
              ...(after ? { id: { gt: after } } : {}),
              organizationId: { not: org },
              picture: { in: links },
            },
            select: { id: true, picture: true },
          }),
        (integration) => [integration.picture]
      );
      await scan(
        (links, after) => {
          // Both columns contain serialized JSON. Search for the filename
          // ending (also matches escaped slashes), then compare exact URLs.
          const endings = new Set(
            links.map((link) =>
              JSON.stringify(link.slice(link.lastIndexOf('/') + 1))
                .slice(1)
                .replace(/[\\%_]/g, '\\$&')
            )
          );
          return this._posts.model.post.findMany({
            ...page,
            where: {
              ...(after ? { id: { gt: after } } : {}),
              organizationId: { not: org },
              organization: { deletedAt: null },
              deletedAt: null,
              OR: [...endings].flatMap((contains) => [
                { image: { contains } },
                { settings: { contains } },
              ]),
            },
            select: { id: true, image: true, settings: true },
          });
        },
        (post) => [...postFiles(post.image), ...postFiles(post.settings, true)]
      );
    }
    return [...shared];
  }

  markMediaDeleted(org: string, ids: string[]) {
    return this._media.model.media.updateMany({
      where: {
        id: { in: ids },
        organizationId: org,
        deletedAt: null,
        NOT: mediaWithSurvivingReferences(org),
      },
      data: { deletedAt: new Date() },
    });
  }

  saveMediaInformation(org: string, data: SaveMediaInformationDto) {
    return this._media.model.media.update({
      where: {
        id: data.id,
        organizationId: org,
      },
      data: {
        alt: data.alt,
        thumbnail: data.thumbnail,
        thumbnailTimestamp: data.thumbnailTimestamp,
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        alt: true,
        thumbnail: true,
        path: true,
        thumbnailTimestamp: true,
      },
    });
  }

  async getMedia(org: string, page: number, search?: string) {
    const pageNum = (page || 1) - 1;
    const trimmedSearch = search?.trim();
    const searchFilter = trimmedSearch
      ? {
          originalName: {
            contains: trimmedSearch,
            mode: 'insensitive' as const,
          },
        }
      : {};
    const query = {
      where: {
        organization: {
          id: org,
        },
        deletedAt: null,
        status: { not: 'processing' },
        ...searchFilter,
      },
    };
    const pages = Math.ceil((await this._media.model.media.count(query)) / 18);
    const results = await this._media.model.media.findMany({
      where: {
        organizationId: org,
        deletedAt: null,
        // still being normalized: it shows up once the workflow releases it
        status: { not: 'processing' },
        ...searchFilter,
      },
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        id: true,
        name: true,
        originalName: true,
        path: true,
        thumbnail: true,
        alt: true,
        thumbnailTimestamp: true,
        createdAt: true,
      },
      skip: pageNum * 18,
      take: 18,
    });

    return {
      pages,
      results,
    };
  }
}
