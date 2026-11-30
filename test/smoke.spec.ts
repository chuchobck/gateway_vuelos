import { spawn } from 'node:child_process';
import { TABLA_RUTAS } from '../src/rutas/tabla-rutas';
import { GatewayDePrueba, Servicios } from './utils/gateway';

/** Corre scripts/smoke.sh de verdad contra un gateway levantado en el proceso. */
const correrSmoke = (base: string, entorno: Record<string, string>) =>
  new Promise<{ codigo: number | null; salida: string }>((resolver) => {
    const hijo = spawn('bash', ['scripts/smoke.sh', base], {
      env: { ...process.env, ...entorno },
    });
    let salida = '';
    hijo.stdout.on('data', (t: Buffer) => (salida += t.toString()));
    hijo.stderr.on('data', (t: Buffer) => (salida += t.toString()));
    hijo.on('close', (codigo) => resolver({ codigo, salida }));
  });

describe('smoke.sh', () => {
  const servicios = new Servicios();
  beforeAll(() => servicios.iniciar());
  afterAll(() => servicios.detener());

  it('sin bff (como el CI): /graphql y /graphql/mobile dan 502 y el smoke termina en 0', async () => {
    const gateway = await new GatewayDePrueba(servicios, {
      UPSTREAM_BFF_URL: 'http://127.0.0.1:9',
    }).iniciar();
    try {
      const { codigo, salida } = await correrSmoke(gateway.base, {});
      expect(salida).toContain('ok   consulta __typename en /graphql/mobile, sin bff');
      expect(salida).not.toContain('MAL');
      expect(codigo).toBe(0);
    } finally {
      await gateway.detener();
    }
  }, 60_000);

  it('con bff (SMOKE_BFF=1): las dos rutas dan 200 y el smoke termina en 0', async () => {
    const gateway = await new GatewayDePrueba(servicios).iniciar();
    try {
      const { codigo, salida } = await correrSmoke(gateway.base, { SMOKE_BFF: '1' });
      expect(salida).toContain('ok   consulta __typename en /graphql/mobile, con bff real');
      expect(salida).not.toContain('MAL');
      expect(codigo).toBe(0);
    } finally {
      await gateway.detener();
    }
  }, 60_000);

  it('un 404 en /graphql/mobile (regla ausente) hace fallar el smoke en los dos escenarios', async () => {
    const sinMobile = TABLA_RUTAS.filter((r) => r.patron !== '/graphql/mobile');
    const escenarios: Record<string, string>[] = [{}, { SMOKE_BFF: '1' }];
    for (const entorno of escenarios) {
      const gateway = await new GatewayDePrueba(servicios, {}, sinMobile).iniciar();
      try {
        const { codigo, salida } = await correrSmoke(gateway.base, entorno);
        expect(salida).toMatch(/MAL {2}consulta __typename en \/graphql\/mobile.*llegó 404/);
        expect(codigo).not.toBe(0);
      } finally {
        await gateway.detener();
      }
    }
  }, 60_000);
});
