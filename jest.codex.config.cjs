module.exports = {
  testEnvironment: 'node',
  transform: {
    '^.+\\.(t|j)sx?$': [
      'ts-jest',
      {
        tsconfig: {
          module: 'commonjs',
          target: 'es2021',
          esModuleInterop: true,
          experimentalDecorators: true,
          emitDecoratorMetadata: true,
          noImplicitAny: false,
        },
      },
    ],
  },
  testMatch: [
    // Run all startup scenarios with pnpm --filter postiz-orchestrator test:startup
    '<rootDir>/apps/orchestrator/test/bootstrap.smoke.spec.ts',
    '<rootDir>/apps/orchestrator/src/activities/post.activity.spec.ts',
    '<rootDir>/apps/orchestrator/src/health.controller.spec.ts',
    '<rootDir>/apps/orchestrator/src/workflows/missing.post.workflow.spec.ts',
    '<rootDir>/apps/orchestrator/src/workflows/post-workflows/post.workflow.v1.0.5.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/database/prisma/api-tokens/api-token.service.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/database/prisma/posts/posts.service.spec.ts',
    '<rootDir>/apps/backend/src/api/routes/no.auth.integrations.controller.spec.ts',
    '<rootDir>/apps/backend/src/services/auth/permissions/scope.guard.spec.ts',
    '<rootDir>/apps/backend/src/services/auth/instance-admin.middleware.spec.ts',
    '<rootDir>/apps/backend/src/public-api/routes/v1/public.integrations.controller.spec.ts',
    '<rootDir>/apps/backend/src/public-api/routes/v1/admin/admin.controller.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/database/prisma/organizations/admin.repository.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/integrations/postiz-auth-contract.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/integrations/refresh.integration.service.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/integrations/token.refresh.errors.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/integrations/social/meta-graph.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/integrations/social/tiktok.provider.spec.ts',
    '<rootDir>/libraries/nestjs-libraries/src/integrations/social/youtube.provider.spec.ts',
  ],
  moduleNameMapper: {
    '^@gitroom/nestjs-libraries/(.*)$':
      '<rootDir>/libraries/nestjs-libraries/src/$1',
    '^@gitroom/backend/(.*)$': '<rootDir>/apps/backend/src/$1',
    '^@gitroom/helpers/(.*)$': '<rootDir>/libraries/helpers/src/$1',
    '^@gitroom/orchestrator/(.*)$': '<rootDir>/apps/orchestrator/src/$1',
  },
};
