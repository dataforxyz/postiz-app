-- Apply the entire upgrade as one PostgreSQL statement. This keeps the
-- foreign-key and index replacements atomic and lets Prisma record the
-- original error if a new constraint (e.g. the Mastra span key) fails.
DO $upgrade$
BEGIN
    -- The historical SQL bootstrap lacks the announcement and creation-method
    -- objects. A d603417f db-push installation already has all of them, including
    -- the single-column index superseded by the new calendar index.
    IF to_regclass(format('%I.%I', current_schema(), 'Announcement')) IS NULL THEN
        CREATE TYPE "CreationMethod" AS ENUM ('UNKNOWN', 'WEB', 'MCP', 'API', 'AUTOPOST', 'CLI');
        CREATE TYPE "AnnouncementColor" AS ENUM ('INFO', 'WARNING', 'ERROR');
        CREATE TABLE "Announcement" (
            "id" TEXT NOT NULL,
            "title" TEXT NOT NULL,
            "description" TEXT NOT NULL,
            "color" "AnnouncementColor" NOT NULL DEFAULT 'INFO',
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

            CONSTRAINT "Announcement_pkey" PRIMARY KEY ("id")
        );
        ALTER TABLE "Post" ADD COLUMN "creationMethod" "CreationMethod" NOT NULL DEFAULT 'UNKNOWN';
    ELSE
        DROP INDEX "Post_creationMethod_idx";
    END IF;

    -- CreateEnum
    CREATE TYPE "AutomationRunStatus" AS ENUM ('QUEUED', 'SENT', 'SKIPPED', 'FAILED');

    -- AlterEnum
    ALTER TYPE "Provider" ADD VALUE 'APPLE';

    -- DropForeignKey
    ALTER TABLE "Comments" DROP CONSTRAINT "Comments_userId_fkey";

    -- DropForeignKey
    ALTER TABLE "OAuthApp" DROP CONSTRAINT "OAuthApp_organizationId_fkey";

    -- DropIndex
    DROP INDEX "Media_name_idx";

    -- DropIndex
    DROP INDEX "Media_organizationId_idx";

    -- DropIndex
    DROP INDEX "Media_type_idx";

    -- DropIndex
    DROP INDEX "Post_deletedAt_idx";

    -- DropIndex
    DROP INDEX "Post_approvedSubmitForOrder_idx";

    -- DropIndex
    DROP INDEX "Post_updatedAt_idx";

    -- DropIndex
    DROP INDEX "Post_releaseURL_idx";

    -- DropIndex
    DROP INDEX "Notifications_deletedAt_idx";

    -- AlterTable
    ALTER TABLE "Organization" ADD COLUMN     "autoLinkPreview" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN     "deletedAt" TIMESTAMP(3);

    -- AlterTable
    ALTER TABLE "User" ADD COLUMN     "deletedAt" TIMESTAMP(3),
    ADD COLUMN     "reviewAskCount" INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN     "reviewAskedAt" TIMESTAMP(3),
    ADD COLUMN     "reviewBannerClosedAt" TIMESTAMP(3),
    ADD COLUMN     "reviewClickedAt" TIMESTAMP(3),
    ADD COLUMN     "reviewOptOutAt" TIMESTAMP(3),
    ADD COLUMN     "sendInfoEmails" BOOLEAN NOT NULL DEFAULT true,
    ADD COLUMN     "sessionsValidAfter" TIMESTAMP(3),
    ADD COLUMN     "timezoneName" TEXT;

    -- AlterTable
    ALTER TABLE "Media" ADD COLUMN     "processingError" TEXT,
    ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'ready';

    -- AlterTable
    ALTER TABLE "Credits" ADD COLUMN     "mediaId" TEXT,
    ADD COLUMN     "source" TEXT;

    -- AlterTable
    ALTER TABLE "Subscription" ADD COLUMN     "provider" TEXT NOT NULL DEFAULT 'stripe';

    -- AlterTable
    ALTER TABLE "Integration" ADD COLUMN     "customName" TEXT,
    ADD COLUMN     "scopes" TEXT;

    -- AlterTable
    ALTER TABLE "Comments" ADD COLUMN     "anchorEnd" INTEGER,
    ADD COLUMN     "anchorQuote" TEXT,
    ADD COLUMN     "anchorStart" INTEGER,
    ADD COLUMN     "displayName" TEXT,
    ADD COLUMN     "parentId" TEXT,
    ADD COLUMN     "resolvedAt" TIMESTAMP(3),
    ALTER COLUMN "userId" DROP NOT NULL;

    -- AlterTable
    ALTER TABLE "Post" ADD COLUMN     "automationId" TEXT,
    ADD COLUMN     "batchId" TEXT,
    ADD COLUMN     "note" TEXT,
    ADD COLUMN     "publishedAt" TIMESTAMP(3);

    -- AlterTable
    ALTER TABLE "mastra_ai_spans" ADD COLUMN     "entityId" TEXT,
    ADD COLUMN     "entityName" TEXT,
    ADD COLUMN     "entityType" TEXT,
    ADD COLUMN     "entityVersionId" TEXT,
    ADD COLUMN     "environment" TEXT,
    ADD COLUMN     "experimentId" TEXT,
    ADD COLUMN     "organizationId" TEXT,
    ADD COLUMN     "parentEntityId" TEXT,
    ADD COLUMN     "parentEntityName" TEXT,
    ADD COLUMN     "parentEntityType" TEXT,
    ADD COLUMN     "parentEntityVersionId" TEXT,
    ADD COLUMN     "requestContext" JSONB,
    ADD COLUMN     "requestId" TEXT,
    ADD COLUMN     "resourceId" TEXT,
    ADD COLUMN     "rootEntityId" TEXT,
    ADD COLUMN     "rootEntityName" TEXT,
    ADD COLUMN     "rootEntityType" TEXT,
    ADD COLUMN     "rootEntityVersionId" TEXT,
    ADD COLUMN     "runId" TEXT,
    ADD COLUMN     "serviceName" TEXT,
    ADD COLUMN     "sessionId" TEXT,
    ADD COLUMN     "source" TEXT,
    ADD COLUMN     "tags" JSONB,
    ADD COLUMN     "threadId" TEXT,
    ADD COLUMN     "userId" TEXT,
    ADD CONSTRAINT "public_mastra_ai_spans_traceid_spanid_pk" PRIMARY KEY ("traceId", "spanId");

    -- AlterTable
    ALTER TABLE "mastra_scorers" ADD COLUMN     "batchId" TEXT,
    ADD COLUMN     "datasetId" TEXT,
    ADD COLUMN     "datasetItemId" TEXT,
    ADD COLUMN     "organizationId" TEXT,
    ADD COLUMN     "projectId" TEXT,
    ADD COLUMN     "requestContext" JSONB;

    -- AlterTable
    ALTER TABLE "OAuthApp" ADD COLUMN     "dynamic" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN     "redirectUris" TEXT,
    ADD COLUMN     "tokenEndpointAuthMethod" TEXT,
    ALTER COLUMN "organizationId" DROP NOT NULL,
    ALTER COLUMN "clientSecret" DROP NOT NULL;

    -- AlterTable
    ALTER TABLE "OAuthAuthorization" ADD COLUMN     "codeChallenge" TEXT,
    ADD COLUMN     "codeChallengeMethod" TEXT,
    ADD COLUMN     "platform" TEXT,
    ADD COLUMN     "redirectUri" TEXT;

    -- CreateTable
    CREATE TABLE "Clipping" (
        "id" TEXT NOT NULL,
        "organizationId" TEXT NOT NULL,
        "url" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'analysing',
        "error" TEXT,
        "title" TEXT,
        "thumbnail" TEXT,
        "duration" INTEGER,
        "maxClips" INTEGER NOT NULL DEFAULT 5,
        "fit" TEXT NOT NULL DEFAULT 'blur',
        "integrations" TEXT NOT NULL,
        "creditsId" TEXT,
        "deletedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,

        CONSTRAINT "Clipping_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "ClippingClip" (
        "id" TEXT NOT NULL,
        "clippingId" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "content" TEXT NOT NULL,
        "start" DOUBLE PRECISION NOT NULL,
        "end" DOUBLE PRECISION NOT NULL,
        "trimStart" INTEGER,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "error" TEXT,
        "mediaId" TEXT,
        "path" TEXT,
        "thumbnail" TEXT,
        "draftedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,

        CONSTRAINT "ClippingClip_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "Automation" (
        "id" TEXT NOT NULL,
        "organizationId" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "platform" TEXT NOT NULL,
        "data" TEXT NOT NULL,
        "channels" TEXT[] DEFAULT ARRAY[]::TEXT[],
        "activated" BOOLEAN NOT NULL DEFAULT true,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        "deletedAt" TIMESTAMP(3),

        CONSTRAINT "Automation_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "AutomationRun" (
        "id" TEXT NOT NULL,
        "organizationId" TEXT NOT NULL,
        "automationId" TEXT NOT NULL,
        "integrationId" TEXT NOT NULL,
        "platform" TEXT NOT NULL,
        "accountId" TEXT NOT NULL,
        "postId" TEXT,
        "releaseId" TEXT NOT NULL,
        "eventId" TEXT NOT NULL,
        "senderId" TEXT NOT NULL,
        "senderName" TEXT,
        "text" TEXT NOT NULL,
        "status" "AutomationRunStatus" NOT NULL DEFAULT 'QUEUED',
        "reason" TEXT,
        "replyId" TEXT,
        "messageId" TEXT,
        "recipientId" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,

        CONSTRAINT "AutomationRun_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "AutomationOptOut" (
        "id" TEXT NOT NULL,
        "platform" TEXT NOT NULL,
        "accountId" TEXT NOT NULL,
        "senderId" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "AutomationOptOut_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_agent_versions" (
        "id" TEXT NOT NULL,
        "agentId" TEXT NOT NULL,
        "versionNumber" INTEGER NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "instructions" TEXT NOT NULL,
        "model" JSONB NOT NULL,
        "tools" JSONB,
        "defaultOptions" JSONB,
        "workflows" JSONB,
        "agents" JSONB,
        "integrationTools" JSONB,
        "inputProcessors" JSONB,
        "outputProcessors" JSONB,
        "memory" JSONB,
        "scorers" JSONB,
        "mcpClients" JSONB,
        "requestContextSchema" JSONB,
        "workspace" JSONB,
        "skills" JSONB,
        "skillsFormat" TEXT,
        "changedFields" JSONB,
        "changeMessage" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "durable" JSONB,
        "browser" JSONB,
        "toolProviders" JSONB,

        CONSTRAINT "mastra_agent_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_agents" (
        "id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "activeVersionId" TEXT,
        "authorId" TEXT,
        "metadata" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "visibility" TEXT,
        "favoriteCount" INTEGER,

        CONSTRAINT "mastra_agents_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_background_tasks" (
        "id" TEXT NOT NULL,
        "tool_call_id" TEXT NOT NULL,
        "tool_name" TEXT NOT NULL,
        "agent_id" TEXT NOT NULL,
        "run_id" TEXT NOT NULL,
        "thread_id" TEXT,
        "resource_id" TEXT,
        "status" TEXT NOT NULL,
        "args" JSONB NOT NULL,
        "result" JSONB,
        "error" JSONB,
        "suspend_payload" JSONB,
        "retry_count" INTEGER NOT NULL,
        "max_retries" INTEGER NOT NULL,
        "timeout_ms" INTEGER NOT NULL,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "startedAt" TIMESTAMP(6),
        "suspendedAt" TIMESTAMP(6),
        "completedAt" TIMESTAMP(6),
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "startedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "suspendedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "completedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_background_tasks_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_channel_config" (
        "platform" TEXT NOT NULL,
        "data" JSONB NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_channel_config_pkey" PRIMARY KEY ("platform")
    );

    -- CreateTable
    CREATE TABLE "mastra_channel_installations" (
        "id" TEXT NOT NULL,
        "platform" TEXT NOT NULL,
        "agentId" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "webhookId" TEXT,
        "data" JSONB NOT NULL,
        "configHash" TEXT,
        "error" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_channel_installations_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_dataset_items" (
        "id" TEXT NOT NULL,
        "datasetId" TEXT NOT NULL,
        "datasetVersion" INTEGER NOT NULL,
        "validTo" INTEGER,
        "isDeleted" BOOLEAN NOT NULL,
        "input" JSONB NOT NULL,
        "groundTruth" JSONB,
        "requestContext" JSONB,
        "metadata" JSONB,
        "source" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "expectedTrajectory" JSONB,
        "organizationId" TEXT,
        "projectId" TEXT,
        "toolMocks" JSONB,
        "unmockedToolPolicy" TEXT,
        "scorerIds" JSONB,
        "externalId" TEXT,

        CONSTRAINT "mastra_dataset_items_pkey" PRIMARY KEY ("id","datasetVersion")
    );

    -- CreateTable
    CREATE TABLE "mastra_dataset_versions" (
        "id" TEXT NOT NULL,
        "datasetId" TEXT NOT NULL,
        "version" INTEGER NOT NULL,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_dataset_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_datasets" (
        "id" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "metadata" JSONB,
        "inputSchema" JSONB,
        "groundTruthSchema" JSONB,
        "requestContextSchema" JSONB,
        "tags" JSONB,
        "targetType" TEXT,
        "targetIds" JSONB,
        "scorerIds" JSONB,
        "version" INTEGER NOT NULL,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "organizationId" TEXT,
        "projectId" TEXT,
        "candidateKey" TEXT,
        "candidateId" TEXT,

        CONSTRAINT "mastra_datasets_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_experiment_results" (
        "id" TEXT NOT NULL,
        "experimentId" TEXT NOT NULL,
        "itemId" TEXT NOT NULL,
        "itemDatasetVersion" INTEGER,
        "input" JSONB NOT NULL,
        "output" JSONB,
        "groundTruth" JSONB,
        "error" JSONB,
        "startedAt" TIMESTAMP(6) NOT NULL,
        "completedAt" TIMESTAMP(6) NOT NULL,
        "retryCount" INTEGER NOT NULL,
        "traceId" TEXT,
        "status" TEXT,
        "tags" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "startedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "completedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "comment" TEXT,
        "toolMockReport" JSONB,
        "metadata" JSONB,
        "organizationId" TEXT,
        "projectId" TEXT,
        "attempt" INTEGER,

        CONSTRAINT "mastra_experiment_results_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_experiments" (
        "id" TEXT NOT NULL,
        "name" TEXT,
        "description" TEXT,
        "metadata" JSONB,
        "datasetId" TEXT,
        "datasetVersion" INTEGER,
        "targetType" TEXT NOT NULL,
        "targetId" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "totalItems" INTEGER NOT NULL,
        "succeededCount" INTEGER NOT NULL,
        "failedCount" INTEGER NOT NULL,
        "skippedCount" INTEGER NOT NULL,
        "startedAt" TIMESTAMP(6),
        "completedAt" TIMESTAMP(6),
        "agentVersion" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "startedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "completedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "organizationId" TEXT,
        "projectId" TEXT,
        "provenance" JSONB,
        "runnerAttestation" JSONB,
        "experimentSetId" TEXT,
        "comparisonId" TEXT,
        "variantId" TEXT,
        "trialIndex" INTEGER,
        "scorerIds" JSONB,

        CONSTRAINT "mastra_experiments_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_favorites" (
        "userId" TEXT NOT NULL,
        "entityType" TEXT NOT NULL,
        "entityId" TEXT NOT NULL,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_favorites_pkey" PRIMARY KEY ("userId","entityType","entityId")
    );

    -- CreateTable
    CREATE TABLE "mastra_knowledge_activity" (
        "id" TEXT NOT NULL,
        "action" TEXT NOT NULL,
        "recordType" TEXT NOT NULL,
        "recordId" TEXT NOT NULL,
        "scope" JSONB NOT NULL,
        "scopeKey" TEXT NOT NULL,
        "sourceThreadId" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_knowledge_activity_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_knowledge_cursors" (
        "sourceThreadId" TEXT NOT NULL,
        "agent" TEXT NOT NULL,
        "lastKnowledgeId" TEXT NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_knowledge_cursors_pkey" PRIMARY KEY ("sourceThreadId","agent")
    );

    -- CreateTable
    CREATE TABLE "mastra_knowledge_mentions" (
        "sourceType" TEXT NOT NULL,
        "sourceId" TEXT NOT NULL,
        "recordId" TEXT NOT NULL,

        CONSTRAINT "mastra_knowledge_mentions_pkey" PRIMARY KEY ("sourceType","sourceId","recordId")
    );

    -- CreateTable
    CREATE TABLE "mastra_knowledge_nodes" (
        "id" TEXT NOT NULL,
        "type" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "canonicalName" TEXT NOT NULL,
        "kind" TEXT,
        "content" TEXT,
        "description" TEXT,
        "scope" JSONB NOT NULL,
        "scopeKey" TEXT NOT NULL,
        "version" INTEGER NOT NULL,
        "mergedInto" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_knowledge_nodes_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_knowledge_records" (
        "id" TEXT NOT NULL,
        "node" TEXT NOT NULL,
        "text" TEXT NOT NULL,
        "scope" JSONB NOT NULL,
        "scopeKey" TEXT NOT NULL,
        "sourceThreadId" TEXT NOT NULL,
        "capturedAt" TIMESTAMP(6) NOT NULL,
        "when" TIMESTAMP(6),
        "maxScope" TEXT,
        "metadata" JSONB,
        "deletedAt" TIMESTAMP(6),
        "deletedBy" TEXT,
        "capturedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "whenZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "deletedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_knowledge_records_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_knowledge_semantic_outbox" (
        "id" TEXT NOT NULL,
        "idempotencyKey" TEXT NOT NULL,
        "documentId" TEXT NOT NULL,
        "documentType" TEXT NOT NULL,
        "operation" TEXT NOT NULL,
        "scope" JSONB NOT NULL,
        "scopeKey" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "attempts" INTEGER NOT NULL,
        "availableAt" TIMESTAMP(6) NOT NULL,
        "claimedAt" TIMESTAMP(6),
        "claimedBy" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "completedAt" TIMESTAMP(6),
        "availableAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "claimedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "completedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_knowledge_semantic_outbox_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_mcp_client_versions" (
        "id" TEXT NOT NULL,
        "mcpClientId" TEXT NOT NULL,
        "versionNumber" INTEGER NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "servers" JSONB NOT NULL,
        "changedFields" JSONB,
        "changeMessage" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_mcp_client_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_mcp_clients" (
        "id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "activeVersionId" TEXT,
        "authorId" TEXT,
        "metadata" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_mcp_clients_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_mcp_server_versions" (
        "id" TEXT NOT NULL,
        "mcpServerId" TEXT NOT NULL,
        "versionNumber" INTEGER NOT NULL,
        "name" TEXT NOT NULL,
        "version" TEXT NOT NULL,
        "description" TEXT,
        "instructions" TEXT,
        "repository" JSONB,
        "releaseDate" TEXT,
        "isLatest" BOOLEAN,
        "packageCanonical" TEXT,
        "tools" JSONB,
        "agents" JSONB,
        "workflows" JSONB,
        "changedFields" JSONB,
        "changeMessage" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_mcp_server_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_mcp_servers" (
        "id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "activeVersionId" TEXT,
        "authorId" TEXT,
        "metadata" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_mcp_servers_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_notifications" (
        "id" TEXT NOT NULL,
        "threadId" TEXT NOT NULL,
        "source" TEXT NOT NULL,
        "kind" TEXT NOT NULL,
        "priority" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "summary" TEXT NOT NULL,
        "payload" JSONB,
        "resourceId" TEXT,
        "agentId" TEXT,
        "sourceId" TEXT,
        "dedupeKey" TEXT,
        "coalesceKey" TEXT,
        "coalescedCount" INTEGER NOT NULL,
        "attributes" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "deliveredAt" TIMESTAMP(6),
        "seenAt" TIMESTAMP(6),
        "dismissedAt" TIMESTAMP(6),
        "archivedAt" TIMESTAMP(6),
        "discardedAt" TIMESTAMP(6),
        "deliverAt" TIMESTAMP(6),
        "summaryAt" TIMESTAMP(6),
        "deliveryReason" TEXT,
        "deliveryAttempts" INTEGER NOT NULL,
        "lastDeliveryAttemptAt" TIMESTAMP(6),
        "lastDeliveryError" TEXT,
        "deliveredSignalId" TEXT,
        "summarySignalId" TEXT,
        "metadata" JSONB,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "deliveredAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "seenAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "dismissedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "archivedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "discardedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "deliverAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "summaryAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "lastDeliveryAttemptAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP
    );

    -- CreateTable
    CREATE TABLE "mastra_observational_memory" (
        "id" TEXT NOT NULL,
        "lookupKey" TEXT NOT NULL,
        "scope" TEXT NOT NULL,
        "resourceId" TEXT,
        "threadId" TEXT,
        "activeObservations" TEXT NOT NULL,
        "activeObservationsPendingUpdate" TEXT,
        "originType" TEXT NOT NULL,
        "config" TEXT NOT NULL,
        "generationCount" INTEGER NOT NULL,
        "lastObservedAt" TIMESTAMP(6),
        "lastReflectionAt" TIMESTAMP(6),
        "pendingMessageTokens" INTEGER NOT NULL,
        "totalTokensObserved" INTEGER NOT NULL,
        "observationTokenCount" INTEGER NOT NULL,
        "isObserving" BOOLEAN NOT NULL,
        "isReflecting" BOOLEAN NOT NULL,
        "observedMessageIds" JSONB,
        "observedTimezone" TEXT,
        "bufferedObservations" TEXT,
        "bufferedObservationTokens" INTEGER,
        "bufferedMessageIds" JSONB,
        "bufferedReflection" TEXT,
        "bufferedReflectionTokens" INTEGER,
        "bufferedReflectionInputTokens" INTEGER,
        "reflectedObservationLineCount" INTEGER,
        "bufferedObservationChunks" JSONB,
        "isBufferingObservation" BOOLEAN NOT NULL,
        "isBufferingReflection" BOOLEAN NOT NULL,
        "lastBufferedAtTokens" INTEGER NOT NULL,
        "lastBufferedAtTime" TIMESTAMP(6),
        "metadata" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "lastObservedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "lastReflectionAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "lastBufferedAtTimeZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_observational_memory_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_prompt_block_versions" (
        "id" TEXT NOT NULL,
        "blockId" TEXT NOT NULL,
        "versionNumber" INTEGER NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "content" TEXT NOT NULL,
        "rules" JSONB,
        "requestContextSchema" JSONB,
        "changedFields" JSONB,
        "changeMessage" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_prompt_block_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_prompt_blocks" (
        "id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "activeVersionId" TEXT,
        "authorId" TEXT,
        "metadata" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_prompt_blocks_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_schedule_triggers" (
        "id" TEXT NOT NULL,
        "schedule_id" TEXT NOT NULL,
        "run_id" TEXT,
        "scheduled_fire_at" BIGINT NOT NULL,
        "actual_fire_at" BIGINT NOT NULL,
        "outcome" TEXT NOT NULL,
        "error" TEXT,
        "trigger_kind" TEXT NOT NULL,
        "parent_trigger_id" TEXT,
        "metadata" JSONB,

        CONSTRAINT "mastra_schedule_triggers_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_schedules" (
        "id" TEXT NOT NULL,
        "target" JSONB NOT NULL,
        "cron" TEXT NOT NULL,
        "timezone" TEXT,
        "status" TEXT NOT NULL,
        "next_fire_at" BIGINT NOT NULL,
        "last_fire_at" BIGINT,
        "last_run_id" TEXT,
        "created_at" BIGINT NOT NULL,
        "updated_at" BIGINT NOT NULL,
        "metadata" JSONB,
        "owner_type" TEXT,
        "owner_id" TEXT,

        CONSTRAINT "mastra_schedules_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_scorer_definition_versions" (
        "id" TEXT NOT NULL,
        "scorerDefinitionId" TEXT NOT NULL,
        "versionNumber" INTEGER NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "type" TEXT NOT NULL,
        "model" JSONB,
        "instructions" TEXT,
        "scoreRange" JSONB,
        "presetConfig" JSONB,
        "defaultSampling" JSONB,
        "changedFields" JSONB,
        "changeMessage" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_scorer_definition_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_scorer_definitions" (
        "id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "activeVersionId" TEXT,
        "authorId" TEXT,
        "metadata" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "organizationId" TEXT,
        "projectId" TEXT,

        CONSTRAINT "mastra_scorer_definitions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_skill_blobs" (
        "hash" TEXT NOT NULL,
        "content" TEXT NOT NULL,
        "size" INTEGER NOT NULL,
        "mimeType" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_skill_blobs_pkey" PRIMARY KEY ("hash")
    );

    -- CreateTable
    CREATE TABLE "mastra_skill_versions" (
        "id" TEXT NOT NULL,
        "skillId" TEXT NOT NULL,
        "versionNumber" INTEGER NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT NOT NULL,
        "instructions" TEXT NOT NULL,
        "license" TEXT,
        "compatibility" JSONB,
        "source" JSONB,
        "references" JSONB,
        "scripts" JSONB,
        "assets" JSONB,
        "metadata" JSONB,
        "tree" JSONB,
        "changedFields" JSONB,
        "changeMessage" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "files" JSONB,

        CONSTRAINT "mastra_skill_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_skills" (
        "id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "activeVersionId" TEXT,
        "authorId" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "visibility" TEXT,
        "favoriteCount" INTEGER,

        CONSTRAINT "mastra_skills_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_thread_state" (
        "threadId" TEXT NOT NULL,
        "type" TEXT NOT NULL,
        "value" JSONB NOT NULL,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_thread_state_pkey" PRIMARY KEY ("threadId","type")
    );

    -- CreateTable
    CREATE TABLE "mastra_tool_provider_connections" (
        "authorId" TEXT NOT NULL,
        "providerId" TEXT NOT NULL,
        "connectionId" TEXT NOT NULL,
        "toolkit" TEXT NOT NULL,
        "label" TEXT,
        "scope" TEXT NOT NULL,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_tool_provider_connections_pkey" PRIMARY KEY ("authorId","providerId","connectionId")
    );

    -- CreateTable
    CREATE TABLE "mastra_workflow_definitions" (
        "id" TEXT NOT NULL,
        "description" TEXT,
        "metadata" JSONB,
        "inputSchema" JSONB NOT NULL,
        "outputSchema" JSONB NOT NULL,
        "stateSchema" JSONB,
        "requestContextSchema" JSONB,
        "graph" JSONB NOT NULL,
        "schedule" JSONB,
        "status" TEXT NOT NULL,
        "source" TEXT NOT NULL,
        "authorId" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_workflow_definitions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_workspace_versions" (
        "id" TEXT NOT NULL,
        "workspaceId" TEXT NOT NULL,
        "versionNumber" INTEGER NOT NULL,
        "name" TEXT NOT NULL,
        "description" TEXT,
        "filesystem" JSONB,
        "sandbox" JSONB,
        "mounts" JSONB,
        "search" JSONB,
        "skills" JSONB,
        "tools" JSONB,
        "autoSync" BOOLEAN,
        "operationTimeout" INTEGER,
        "changedFields" JSONB,
        "changeMessage" TEXT,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_workspace_versions_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "mastra_workspaces" (
        "id" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "activeVersionId" TEXT,
        "authorId" TEXT,
        "metadata" JSONB,
        "createdAt" TIMESTAMP(6) NOT NULL,
        "updatedAt" TIMESTAMP(6) NOT NULL,
        "createdAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,
        "updatedAtZ" TIMESTAMPTZ(6) DEFAULT CURRENT_TIMESTAMP,

        CONSTRAINT "mastra_workspaces_pkey" PRIMARY KEY ("id")
    );

    -- CreateTable
    CREATE TABLE "OAuthSelfHostedAuthorization" (
        "id" TEXT NOT NULL,
        "oauthAppId" TEXT NOT NULL,
        "mcpUrl" TEXT NOT NULL,
        "apiKey" TEXT NOT NULL,
        "email" TEXT,
        "accessToken" TEXT,
        "authorizationCode" TEXT,
        "codeExpiresAt" TIMESTAMP(3),
        "codeChallenge" TEXT,
        "codeChallengeMethod" TEXT,
        "redirectUri" TEXT,
        "revokedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,

        CONSTRAINT "OAuthSelfHostedAuthorization_pkey" PRIMARY KEY ("id")
    );

    -- CreateIndex
    CREATE INDEX "Clipping_organizationId_idx" ON "Clipping"("organizationId");

    -- CreateIndex
    CREATE INDEX "Clipping_deletedAt_idx" ON "Clipping"("deletedAt");

    -- CreateIndex
    CREATE INDEX "ClippingClip_clippingId_idx" ON "ClippingClip"("clippingId");

    -- CreateIndex
    CREATE INDEX "Automation_organizationId_idx" ON "Automation"("organizationId");

    -- CreateIndex
    CREATE INDEX "Automation_deletedAt_idx" ON "Automation"("deletedAt");

    -- CreateIndex
    CREATE INDEX "AutomationRun_organizationId_status_createdAt_idx" ON "AutomationRun"("organizationId", "status", "createdAt");

    -- CreateIndex
    CREATE INDEX "AutomationRun_organizationId_senderId_createdAt_idx" ON "AutomationRun"("organizationId", "senderId", "createdAt");

    -- CreateIndex
    CREATE INDEX "AutomationRun_integrationId_status_createdAt_idx" ON "AutomationRun"("integrationId", "status", "createdAt");

    -- CreateIndex
    CREATE INDEX "AutomationRun_automationId_senderId_createdAt_idx" ON "AutomationRun"("automationId", "senderId", "createdAt");

    -- CreateIndex
    CREATE INDEX "AutomationRun_platform_accountId_senderId_idx" ON "AutomationRun"("platform", "accountId", "senderId");

    -- CreateIndex
    CREATE INDEX "AutomationRun_platform_accountId_recipientId_idx" ON "AutomationRun"("platform", "accountId", "recipientId");

    -- CreateIndex
    CREATE INDEX "AutomationRun_postId_idx" ON "AutomationRun"("postId");

    -- CreateIndex
    CREATE INDEX "AutomationRun_createdAt_idx" ON "AutomationRun"("createdAt");

    -- CreateIndex
    CREATE UNIQUE INDEX "AutomationRun_integrationId_eventId_key" ON "AutomationRun"("integrationId", "eventId");

    -- CreateIndex
    CREATE UNIQUE INDEX "AutomationRun_automationId_releaseId_senderId_key" ON "AutomationRun"("automationId", "releaseId", "senderId");

    -- CreateIndex
    CREATE UNIQUE INDEX "AutomationOptOut_platform_accountId_senderId_key" ON "AutomationOptOut"("platform", "accountId", "senderId");

    -- CreateIndex
    CREATE INDEX "mastra_bg_tasks_agent_status_idx" ON "mastra_background_tasks"("agent_id", "status");

    -- CreateIndex
    CREATE INDEX "mastra_bg_tasks_status_created_at_idx" ON "mastra_background_tasks"("status", "createdAt");

    -- CreateIndex
    CREATE INDEX "mastra_bg_tasks_thread_idx" ON "mastra_background_tasks"("thread_id", "createdAt");

    -- CreateIndex
    CREATE INDEX "mastra_bg_tasks_tool_call_idx" ON "mastra_background_tasks"("tool_call_id");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_channel_installations_webhook" ON "mastra_channel_installations"("webhookId");

    -- CreateIndex
    CREATE INDEX "idx_channel_installations_platform_agent" ON "mastra_channel_installations"("platform", "agentId");

    -- CreateIndex
    CREATE INDEX "idx_dataset_items_dataset_validto" ON "mastra_dataset_items"("datasetId", "validTo");

    -- CreateIndex
    CREATE INDEX "idx_dataset_items_dataset_validto_deleted" ON "mastra_dataset_items"("datasetId", "validTo", "isDeleted");

    -- CreateIndex
    CREATE INDEX "idx_dataset_items_dataset_version" ON "mastra_dataset_items"("datasetId", "datasetVersion");

    -- CreateIndex
    CREATE INDEX "idx_dataset_items_external_id_history" ON "mastra_dataset_items"("datasetId", "externalId", "datasetVersion");

    -- CreateIndex
    CREATE INDEX "idx_dataset_items_org_project" ON "mastra_dataset_items"("organizationId", "projectId");

    -- CreateIndex
    CREATE INDEX "idx_dataset_versions_dataset_version" ON "mastra_dataset_versions"("datasetId", "version");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_dataset_versions_dataset_version_unique" ON "mastra_dataset_versions"("datasetId", "version");

    -- CreateIndex
    CREATE INDEX "idx_datasets_candidate" ON "mastra_datasets"("candidateKey", "candidateId");

    -- CreateIndex
    CREATE INDEX "idx_datasets_org_project" ON "mastra_datasets"("organizationId", "projectId");

    -- CreateIndex
    CREATE INDEX "idx_experiment_results_experimentid" ON "mastra_experiment_results"("experimentId");

    -- CreateIndex
    CREATE INDEX "idx_experiment_results_org_project" ON "mastra_experiment_results"("organizationId", "projectId");

    -- CreateIndex
    CREATE INDEX "idx_experiment_results_tags_gin" ON "mastra_experiment_results" USING GIN ("tags");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_experiment_results_exp_item_attempt" ON "mastra_experiment_results"("experimentId", "itemId", "attempt");

    -- CreateIndex
    CREATE INDEX "idx_experiments_datasetid" ON "mastra_experiments"("datasetId");

    -- CreateIndex
    CREATE INDEX "idx_experiments_grouping" ON "mastra_experiments"("experimentSetId", "comparisonId", "variantId", "trialIndex");

    -- CreateIndex
    CREATE INDEX "idx_experiments_org_project" ON "mastra_experiments"("organizationId", "projectId");

    -- CreateIndex
    CREATE INDEX "idx_favorites_entity" ON "mastra_favorites"("entityType", "entityId");

    -- CreateIndex
    CREATE INDEX "idx_knowledge_activity_latest" ON "mastra_knowledge_activity"("id" DESC);

    -- CreateIndex
    CREATE INDEX "idx_knowledge_mentions_record" ON "mastra_knowledge_mentions"("recordId", "sourceType", "sourceId");

    -- CreateIndex
    CREATE INDEX "idx_knowledge_nodes_scope" ON "mastra_knowledge_nodes"("scopeKey", "type");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_knowledge_nodes_identity" ON "mastra_knowledge_nodes"("type", "scopeKey", "canonicalName");

    -- CreateIndex
    CREATE INDEX "idx_knowledge_records_node_latest" ON "mastra_knowledge_records"("node", "id" DESC);

    -- CreateIndex
    CREATE INDEX "idx_knowledge_records_thread_latest" ON "mastra_knowledge_records"("sourceThreadId", "id" DESC);

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_knowledge_outbox_idempotency" ON "mastra_knowledge_semantic_outbox"("idempotencyKey");

    -- CreateIndex
    CREATE INDEX "idx_knowledge_outbox_claim" ON "mastra_knowledge_semantic_outbox"("status", "availableAt", "createdAt");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_mcp_client_versions_client_version" ON "mastra_mcp_client_versions"("mcpClientId", "versionNumber");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_mcp_server_versions_server_version" ON "mastra_mcp_server_versions"("mcpServerId", "versionNumber");

    -- CreateIndex
    CREATE INDEX "idx_notifications_coalescing" ON "mastra_notifications"("threadId", "source", "kind", "status", "agentId", "resourceId", "dedupeKey", "coalesceKey");

    -- CreateIndex
    CREATE INDEX "idx_notifications_due" ON "mastra_notifications"("status", "deliverAt", "summaryAt");

    -- CreateIndex
    CREATE INDEX "idx_notifications_thread_status_updated" ON "mastra_notifications"("threadId", "status", "updatedAt");

    -- CreateIndex
    CREATE INDEX "idx_om_lookup_key" ON "mastra_observational_memory"("lookupKey");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_prompt_block_versions_block_version" ON "mastra_prompt_block_versions"("blockId", "versionNumber");

    -- CreateIndex
    CREATE INDEX "idx_mastra_schedule_triggers_schedule_fire" ON "mastra_schedule_triggers"("schedule_id", "actual_fire_at" DESC);

    -- CreateIndex
    CREATE INDEX "idx_mastra_schedules_status_next_fire" ON "mastra_schedules"("status", "next_fire_at");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_scorer_definition_versions_def_version" ON "mastra_scorer_definition_versions"("scorerDefinitionId", "versionNumber");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_skill_versions_skill_version" ON "mastra_skill_versions"("skillId", "versionNumber");

    -- CreateIndex
    CREATE INDEX "idx_tool_provider_connections_author" ON "mastra_tool_provider_connections"("authorId", "providerId", "toolkit");

    -- CreateIndex
    CREATE INDEX "idx_workflow_definitions_status" ON "mastra_workflow_definitions"("status");

    -- CreateIndex
    CREATE UNIQUE INDEX "idx_workspace_versions_workspace_version" ON "mastra_workspace_versions"("workspaceId", "versionNumber");

    -- CreateIndex
    CREATE INDEX "OAuthSelfHostedAuthorization_accessToken_idx" ON "OAuthSelfHostedAuthorization"("accessToken");

    -- CreateIndex
    CREATE INDEX "OAuthSelfHostedAuthorization_authorizationCode_idx" ON "OAuthSelfHostedAuthorization"("authorizationCode");

    -- CreateIndex
    CREATE INDEX "OAuthSelfHostedAuthorization_oauthAppId_idx" ON "OAuthSelfHostedAuthorization"("oauthAppId");

    -- CreateIndex
    CREATE INDEX "Organization_deletedAt_idx" ON "Organization"("deletedAt");

    -- CreateIndex
    CREATE INDEX "User_providerId_providerName_idx" ON "User"("providerId", "providerName");

    -- CreateIndex
    CREATE INDEX "User_deletedAt_idx" ON "User"("deletedAt");

    -- CreateIndex
    CREATE INDEX "UserOrganization_organizationId_idx" ON "UserOrganization"("organizationId");

    -- CreateIndex
    CREATE INDEX "Media_organizationId_createdAt_deletedAt_status_idx" ON "Media"("organizationId", "createdAt", "deletedAt", "status");

    -- CreateIndex
    CREATE INDEX "Integration_internalId_idx" ON "Integration"("internalId");

    -- CreateIndex
    CREATE INDEX "Comments_parentId_idx" ON "Comments"("parentId");

    -- CreateIndex
    CREATE INDEX "Comments_resolvedAt_idx" ON "Comments"("resolvedAt");

    -- CreateIndex
    CREATE INDEX "Post_batchId_idx" ON "Post"("batchId");

    -- CreateIndex
    CREATE INDEX "Post_publishDate_state_deletedAt_parentPostId_integrationId_idx" ON "Post"("publishDate", "state", "deletedAt", "parentPostId", "integrationId", "organizationId", "creationMethod");

    -- CreateIndex
    CREATE INDEX "Post_organizationId_publishDate_state_deletedAt_idx" ON "Post"("organizationId", "publishDate", "state", "deletedAt");

    -- CreateIndex
    CREATE INDEX "Post_organizationId_intervalInDays_idx" ON "Post"("organizationId", "intervalInDays");

    -- CreateIndex
    CREATE INDEX "Post_releaseId_idx" ON "Post"("releaseId");

    -- CreateIndex
    CREATE INDEX "Notifications_organizationId_createdAt_deletedAt_idx" ON "Notifications"("organizationId", "createdAt", "deletedAt");

    -- CreateIndex
    CREATE INDEX "Errors_createdAt_platform_idx" ON "Errors"("createdAt", "platform");

    -- CreateIndex
    CREATE INDEX "mastra_ai_spans_entitytype_entityid_idx" ON "mastra_ai_spans"("entityType", "entityId");

    -- CreateIndex
    CREATE INDEX "mastra_ai_spans_entitytype_entityname_idx" ON "mastra_ai_spans"("entityType", "entityName");

    -- CreateIndex
    CREATE INDEX "mastra_ai_spans_metadata_gin_idx" ON "mastra_ai_spans" USING GIN ("metadata");

    -- CreateIndex
    CREATE INDEX "mastra_ai_spans_orgid_userid_idx" ON "mastra_ai_spans"("organizationId", "userId");

    -- CreateIndex
    CREATE INDEX "mastra_ai_spans_tags_gin_idx" ON "mastra_ai_spans" USING GIN ("tags");

    -- Prisma's incremental diff treats indexes on the same columns as equivalent.
    -- The merged schema declares both the historical public_mastra_* names and
    -- these names, which @mastra/pg checks by name during initialization.
    CREATE INDEX IF NOT EXISTS "mastra_ai_spans_name_idx" ON "mastra_ai_spans"("name");
    CREATE INDEX IF NOT EXISTS "mastra_ai_spans_parentspanid_startedat_idx" ON "mastra_ai_spans"("parentSpanId", "startedAt" DESC);
    CREATE INDEX IF NOT EXISTS "mastra_ai_spans_spantype_startedat_idx" ON "mastra_ai_spans"("spanType", "startedAt" DESC);
    CREATE INDEX IF NOT EXISTS "mastra_ai_spans_traceid_startedat_idx" ON "mastra_ai_spans"("traceId", "startedAt" DESC);
    CREATE INDEX IF NOT EXISTS "mastra_messages_thread_id_createdat_idx" ON "mastra_messages"("thread_id", "createdAt" DESC);
    CREATE INDEX IF NOT EXISTS "mastra_scores_trace_id_span_id_created_at_idx" ON "mastra_scorers"("traceId", "spanId", "createdAt" DESC);
    CREATE INDEX IF NOT EXISTS "mastra_threads_resourceid_createdat_idx" ON "mastra_threads"("resourceId", "createdAt" DESC);

    -- CreateIndex
    CREATE INDEX "mastra_workflow_snapshot_name_createdat_idx" ON "mastra_workflow_snapshot"("workflow_name", "createdAt" DESC);

    -- CreateIndex
    CREATE INDEX "OAuthApp_dynamic_idx" ON "OAuthApp"("dynamic");

    -- AddForeignKey
    ALTER TABLE "Clipping" ADD CONSTRAINT "Clipping_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "ClippingClip" ADD CONSTRAINT "ClippingClip_clippingId_fkey" FOREIGN KEY ("clippingId") REFERENCES "Clipping"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "Comments" ADD CONSTRAINT "Comments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "Comments" ADD CONSTRAINT "Comments_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Comments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "Automation" ADD CONSTRAINT "Automation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "AutomationRun" ADD CONSTRAINT "AutomationRun_automationId_fkey" FOREIGN KEY ("automationId") REFERENCES "Automation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "AutomationRun" ADD CONSTRAINT "AutomationRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "OAuthApp" ADD CONSTRAINT "OAuthApp_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

    -- AddForeignKey
    ALTER TABLE "OAuthSelfHostedAuthorization" ADD CONSTRAINT "OAuthSelfHostedAuthorization_oauthAppId_fkey" FOREIGN KEY ("oauthAppId") REFERENCES "OAuthApp"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
END;
$upgrade$;
