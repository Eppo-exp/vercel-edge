import {
  Flag,
  VariationType,
  HybridConfigurationStore,
  MemoryOnlyConfigurationStore,
} from '@eppo/js-client-sdk-common';
import { createClient } from '@vercel/edge-config';
import * as md5 from 'md5';
import * as td from 'testdouble';

import {
  IAssignmentTestCase,
  readAssignmentTestData,
  readMockUfcResponse,
  MOCK_UFC_RESPONSE_FILE,
  OBFUSCATED_MOCK_UFC_RESPONSE_FILE,
  getTestAssignments,
  validateTestAssignments,
} from '../test/testHelpers';

import {
  EppoJSClient,
  IAssignmentLogger,
  IClientConfig,
  IEppoClient,
  getInstance,
  init,
  prefetchConfig,
} from './index';

function base64Encode(input: string): string {
  return Buffer.from(input).toString('base64');
}

// Configuration for a single flag within the UFC.
const apiKey = 'dummy';
const baseUrl = 'http://127.0.0.1:4000';

const flagKey = 'mock-experiment';
const obfuscatedFlagKey = md5(flagKey);

const allocationKey = 'traffic-split';
const obfuscatedAllocationKey = base64Encode(allocationKey);

jest.mock('@vercel/edge-config', () => ({
  createClient: jest.fn(),
}));

const mockUfcFlagConfig: Flag = {
  key: obfuscatedFlagKey,
  enabled: true,
  variationType: VariationType.STRING,
  variations: {
    [base64Encode('control')]: {
      key: base64Encode('control'),
      value: base64Encode('control'),
    },
    [base64Encode('variant-1')]: {
      key: base64Encode('variant-1'),
      value: base64Encode('variant-1'),
    },
    [base64Encode('variant-2')]: {
      key: base64Encode('variant-2'),
      value: base64Encode('variant-2'),
    },
  },
  allocations: [
    {
      key: obfuscatedAllocationKey,
      rules: [],
      splits: [
        {
          variationKey: base64Encode('control'),
          shards: [
            {
              salt: base64Encode('some-salt'),
              ranges: [{ start: 0, end: 3400 }],
            },
          ],
        },
        {
          variationKey: base64Encode('variant-1'),
          shards: [
            {
              salt: base64Encode('some-salt'),
              ranges: [{ start: 3400, end: 6700 }],
            },
          ],
        },
        {
          variationKey: base64Encode('variant-2'),
          shards: [
            {
              salt: base64Encode('some-salt'),
              ranges: [{ start: 6700, end: 10000 }],
            },
          ],
        },
      ],
      doLog: true,
    },
  ],
  totalShards: 10000,
};

describe('EppoJSClient E2E test', () => {
  let globalClient: IEppoClient;
  let mockLogger: IAssignmentLogger;
  let mockClient: { get: jest.Mock; has: jest.Mock };

  beforeAll(async () => {
    global.fetch = jest.fn(() => {
      const ufc = readMockUfcResponse(MOCK_UFC_RESPONSE_FILE);

      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(ufc),
      });
    }) as jest.Mock;

    mockLogger = td.object<IAssignmentLogger>();

    mockClient = {
      get: jest.fn(),
      has: jest.fn(),
    };
    (createClient as jest.Mock).mockReturnValue(mockClient);

    globalClient = await init({
      apiKey,
      baseUrl,
      assignmentLogger: mockLogger,
      vercelParams: {
        edgeConfig: 'edge-config',
        edgeConfigStoreId: 'edge-config-store-id',
        vercelApiToken: 'vercel-api-token',
      },
    });
  });

  afterEach(() => {
    td.reset();
    mockLogger = td.object<IAssignmentLogger>();
    globalClient.setLogger(mockLogger);
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  it('returns default value when experiment config is absent', () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    td.replace(HybridConfigurationStore.prototype, 'get', (key: string) => null as null);
    const assignment = globalClient.getStringAssignment(flagKey, 'subject-10', {}, 'default-value');
    expect(assignment).toEqual('default-value');
  });

  it('logs variation assignment and experiment key', () => {
    td.replace(HybridConfigurationStore.prototype, 'get', (key: string) => {
      if (key !== obfuscatedFlagKey) {
        throw new Error('Unexpected key ' + key);
      }

      return mockUfcFlagConfig;
    });

    const subjectAttributes = { foo: 3 };
    globalClient.setLogger(mockLogger);
    const assignment = globalClient.getStringAssignment(
      flagKey,
      'subject-10',
      subjectAttributes,
      'default-value',
    );

    expect(assignment).toEqual('variant-1');
    expect(td.explain(mockLogger.logAssignment).callCount).toEqual(1);
    expect(td.explain(mockLogger?.logAssignment).calls[0]?.args[0].subject).toEqual('subject-10');
    expect(td.explain(mockLogger?.logAssignment).calls[0]?.args[0].featureFlag).toEqual(flagKey);
    expect(td.explain(mockLogger?.logAssignment).calls[0]?.args[0].experiment).toEqual(
      `${flagKey}-${allocationKey}`,
    );
    expect(td.explain(mockLogger?.logAssignment).calls[0]?.args[0].allocation).toEqual(
      `${allocationKey}`,
    );
  });

  it('handles logging exception', () => {
    const mockLogger = td.object<IAssignmentLogger>();
    td.when(mockLogger.logAssignment(td.matchers.anything())).thenThrow(new Error('logging error'));
    td.replace(HybridConfigurationStore.prototype, 'get', (key: string) => {
      if (key !== obfuscatedFlagKey) {
        throw new Error('Unexpected key ' + key);
      }
      return mockUfcFlagConfig;
    });
    const subjectAttributes = { foo: 3 };
    globalClient.setLogger(mockLogger);
    // Start with an empty cache, so that the logger is called.
    globalClient.useNonExpiringInMemoryAssignmentCache();
    const assignment = globalClient.getStringAssignment(
      flagKey,
      'subject-10',
      subjectAttributes,
      'default-value',
    );
    expect(assignment).toEqual('variant-1');
    expect(td.explain(mockLogger.logAssignment).callCount).toEqual(1);
  });

  it('only returns variation if subject matches rules', () => {
    td.replace(HybridConfigurationStore.prototype, 'get', (key: string) => {
      if (key !== obfuscatedFlagKey) {
        throw new Error('Unexpected key ' + key);
      }

      // Modified flag with a single rule.
      return {
        ...mockUfcFlagConfig,
        allocations: [
          {
            ...mockUfcFlagConfig.allocations[0],
            rules: [
              {
                conditions: [
                  {
                    attribute: md5('appVersion'),
                    operator: md5('GT'),
                    value: base64Encode('10'),
                  },
                ],
              },
            ],
          },
        ],
      };
    });

    let assignment = globalClient.getStringAssignment(
      flagKey,
      'subject-10',
      { appVersion: 9 },
      'default-value',
    );
    expect(assignment).toEqual('default-value');
    assignment = globalClient.getStringAssignment(flagKey, 'subject-10', {}, 'default-value');
    expect(assignment).toEqual('default-value');
    assignment = globalClient.getStringAssignment(
      flagKey,
      'subject-10',
      { appVersion: 11 },
      'default-value',
    );
    expect(assignment).toEqual('variant-1');
  });

  describe('UFC Obfuscated Test Cases', () => {
    beforeAll(async () => {
      global.fetch = jest.fn(() => {
        const ufc = readMockUfcResponse(OBFUSCATED_MOCK_UFC_RESPONSE_FILE);

        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(ufc),
        });
      }) as jest.Mock;

      globalClient = await init({
        apiKey,
        baseUrl,
        assignmentLogger: mockLogger,
        vercelParams: {
          edgeConfig: 'edge-config',
          edgeConfigStoreId: 'edge-config-store-id',
          vercelApiToken: 'vercel-api-token',
        },
      });
    });

    afterAll(() => {
      jest.restoreAllMocks();
    });

    it.each(readAssignmentTestData())(
      'test variation assignment splits',
      async ({ flag, variationType, defaultValue, subjects }: IAssignmentTestCase) => {
        const client = getInstance();
        await client.fetchFlagConfigurations();

        const typeAssignmentFunctions = {
          [VariationType.BOOLEAN]: client.getBooleanAssignment.bind(client),
          [VariationType.NUMERIC]: client.getNumericAssignment.bind(client),
          [VariationType.INTEGER]: client.getIntegerAssignment.bind(client),
          [VariationType.STRING]: client.getStringAssignment.bind(client),
          [VariationType.JSON]: client.getJSONAssignment.bind(client),
        };

        const assignmentFn = typeAssignmentFunctions[variationType];
        if (!assignmentFn) {
          throw new Error(`Unknown variation type: ${variationType}`);
        }

        const assignments = getTestAssignments(
          { flag, variationType, defaultValue, subjects },
          assignmentFn,
          true,
        );

        validateTestAssignments(assignments, flag);
      },
    );
  });
});

describe('Configuration saved in Edge Config', () => {
  const ufc = readMockUfcResponse(OBFUSCATED_MOCK_UFC_RESPONSE_FILE);
  const logAssignment = jest.fn();
  const config: IClientConfig = {
    apiKey,
    baseUrl,
    assignmentLogger: { logAssignment },
    vercelParams: {
      edgeConfig: 'edge-config',
      edgeConfigStoreId: 'edge-config-store-id',
      vercelApiToken: 'vercel-api-token',
    },
  };
  let edgeConfigItems: Map<string, unknown>;
  let configRequests: string[];

  beforeEach(() => {
    logAssignment.mockClear();
    edgeConfigItems = new Map();
    configRequests = [];
    (createClient as jest.Mock).mockReturnValue({
      get: async (key: string) => edgeConfigItems.get(key),
      has: async (key: string) => edgeConfigItems.has(key),
    });
    global.fetch = jest.fn(async (url: string, options?: { body: string }) => {
      if (url.startsWith('https://api.vercel.com/')) {
        // Edge Config stores JSON, so a saved value must survive a JSON round trip.
        JSON.parse(options?.body ?? '').items.forEach((item: { key: string; value: unknown }) =>
          edgeConfigItems.set(item.key, item.value),
        );
        return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
      }
      configRequests.push(url);
      return { ok: true, status: 200, json: async () => ufc };
    }) as jest.Mock;
  });

  it('prefetchConfig saves the flags in the format that earlier SDK versions read', async () => {
    await prefetchConfig(config);

    expect(configRequests).toHaveLength(1);
    expect(edgeConfigItems.get('eppo-configuration')).toEqual(ufc.flags);
    expect(typeof edgeConfigItems.get('eppo-configuration-created-at')).toBe('number');
  });

  it('init evaluates saved flags without a request to Eppo', async () => {
    // Only the keys that earlier SDK versions wrote.
    edgeConfigItems.set('eppo-configuration', ufc.flags);
    edgeConfigItems.set('eppo-configuration-created-at', Date.now());

    const client = await init(config);

    const assignmentFunctions = {
      [VariationType.BOOLEAN]: client.getBooleanAssignment.bind(client),
      [VariationType.NUMERIC]: client.getNumericAssignment.bind(client),
      [VariationType.INTEGER]: client.getIntegerAssignment.bind(client),
      [VariationType.STRING]: client.getStringAssignment.bind(client),
      [VariationType.JSON]: client.getJSONAssignment.bind(client),
    };
    readAssignmentTestData().forEach((testCase) => {
      const assignments = getTestAssignments(testCase, assignmentFunctions[testCase.variationType]);
      validateTestAssignments(assignments, testCase.flag);
    });
    expect(configRequests).toHaveLength(0);
    expect(logAssignment).toHaveBeenCalledWith(
      expect.objectContaining({
        format: 'CLIENT',
        metaData: expect.objectContaining({ obfuscated: true }),
      }),
    );
  });
});

describe('prefetchConfig with more than one configuration', () => {
  let saved: Record<string, string[]>;
  let responses: Record<string, () => void>;
  let failNextRead: string | null;

  const configFor = (name: string): IClientConfig => ({
    apiKey: name,
    baseUrl,
    assignmentLogger: { logAssignment: jest.fn() },
    vercelParams: { edgeConfig: name, edgeConfigStoreId: name, vercelApiToken: 'token' },
  });
  const requested = async (name: string) => {
    for (let i = 0; i < 1000 && !responses[name]; i++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(Object.keys(responses)).toContain(name);
  };

  beforeEach(() => {
    saved = {};
    responses = {};
    failNextRead = null;
    (createClient as jest.Mock).mockImplementation((name: string) => ({
      get: async () => {
        if (failNextRead === name) {
          failNextRead = null;
          throw new Error('Edge Config read failed');
        }
      },
      has: async () => false,
    }));
    global.fetch = jest.fn(async (url: string, options?: { body: string }) => {
      const storeId = url.match(/edge-config\/(.*)\/items/)?.[1];
      if (storeId) {
        const [{ key, value }] = JSON.parse(options?.body ?? '').items;
        if (key === 'eppo-configuration') {
          saved[storeId] = Object.keys(value);
        }
        return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
      }
      const key = new URL(url).searchParams.get('apiKey') ?? '';
      await new Promise<void>((resolve) => (responses[key] = resolve));
      return {
        ok: true,
        status: 200,
        json: async () => ({ format: 'CLIENT', flags: { [`flag-of-${key}`]: mockUfcFlagConfig } }),
      };
    }) as jest.Mock;
  });

  it('saves each configuration in its own Edge Config when calls overlap', async () => {
    const first = prefetchConfig(configFor('a'));
    await requested('a');
    const second = prefetchConfig(configFor('b'));
    await requested('b');
    responses.b();
    await second;
    responses.a();
    await first;

    expect(saved).toEqual({ a: ['flag-of-a'], b: ['flag-of-b'] });
  });

  it('fetches its own configuration after a failed read that does not throw', async () => {
    await init(configFor('other'));

    failNextRead = 'a';
    const prefetch = prefetchConfig({ ...configFor('a'), throwOnFailedInitialization: false });
    await requested('a');
    responses.a();
    await prefetch;

    expect(saved).toEqual({ a: ['flag-of-a'] });
  });
});

describe('Assignments before init', () => {
  const client = new EppoJSClient({
    flagConfigurationStore: new MemoryOnlyConfigurationStore(),
  });
  const wasInitialized = EppoJSClient.initialized;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    EppoJSClient.initialized = false;
    warn = jest.spyOn(console, 'warn').mockImplementation();
  });

  afterEach(() => {
    EppoJSClient.initialized = wasInitialized;
    warn.mockRestore();
  });

  it.each<[string, () => unknown, unknown]>([
    ['getStringAssignment', () => client.getStringAssignment('flag', 'user', {}, 'a'), 'a'],
    ['getBoolAssignment', () => client.getBoolAssignment('flag', 'user', {}, true), true],
    ['getBooleanAssignment', () => client.getBooleanAssignment('flag', 'user', {}, true), true],
    ['getIntegerAssignment', () => client.getIntegerAssignment('flag', 'user', {}, 1), 1],
    ['getNumericAssignment', () => client.getNumericAssignment('flag', 'user', {}, 1.5), 1.5],
    ['getJSONAssignment', () => client.getJSONAssignment('flag', 'user', {}, { a: 1 }), { a: 1 }],
    [
      'getStringAssignmentDetails',
      () => client.getStringAssignmentDetails('flag', 'user', {}, 'a').variation,
      'a',
    ],
  ])('%s warns once and returns the default value', (_name, assign, expected) => {
    expect(assign()).toEqual(expected);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
