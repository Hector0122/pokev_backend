import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

// AppModule valida el entorno al importarse: fijarlo antes del require.
process.env.DATABASE_URL ??=
  'postgresql://postgres:test@127.0.0.1:54329/pokev_test';
process.env.APP_API_KEY ??= 'test-key-0123456789';
process.env.NODE_ENV = 'test';

describe('AppController (e2e)', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } =
      require('../src/app.module') as typeof import('../src/app.module');
    /* eslint-enable @typescript-eslint/no-require-imports */
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  afterAll(() => app.close());

  it('GET / responde sin x-app-key (ruta pública)', async () => {
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ok',
      app: 'pokev_backend',
    });
  });
});
