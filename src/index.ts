import {
  IAssignmentDetails,
  IAssignmentLogger,
  validation,
  EppoClient,
  EppoClientParameters,
  FlagConfigurationRequestParameters,
  FormatEnum,
  MemoryOnlyConfigurationStore,
  Flag,
  HybridConfigurationStore,
  MemoryStore,
} from '@eppo/js-client-sdk-common';

import { sdkName, sdkVersion } from './sdk-data';
import VercelAsyncStore from './vercel-async-store';

export {
  IAssignmentDetails,
  IAssignmentLogger,
  IAssignmentEvent,
  IAsyncStore,
} from '@eppo/js-client-sdk-common';

/**
 * The client that `init` and `getInstance` return.
 * @public
 */
export type IEppoClient = EppoClient;

/**
 * Configuration used for initializing the Eppo client
 * @public
 */
export interface IClientConfig {
  /**
   * Eppo API key
   */
  apiKey: string;

  /**
   * Params for setting up connection with Vercel
   *
   * edgeConfig - string given on creation of Vercel Edge Config Store.
   * edgeConfigStoreId - id of created Vercel Edge Config Store.
   * vercelApiToken - Vercel API token with write access. Needed to write configs to Vercel Edge Config Store.
   * edgeConfigExpirationSeconds - Time during which config, stored in vercel, is valid. Defaults to 30 seconds
   */
  vercelParams: {
    edgeConfig: string;
    edgeConfigStoreId: string;
    vercelApiToken: string;
    edgeConfigExpirationSeconds?: number;
    vercelFunctionUrl?: string;
  };

  /**
   * Base URL of the Eppo API.
   * Clients should use the default setting in most cases.
   */
  baseUrl?: string;

  /**
   * Pass a logging implementation to send variation assignments to your data warehouse.
   */
  assignmentLogger: IAssignmentLogger;

  /***
   * Timeout in milliseconds for the HTTPS request for the experiment configuration. (Default: 5000)
   */
  requestTimeoutMs?: number;

  /**
   * Number of additional times the initial configuration request will be attempted if it fails.
   * This is the request typically synchronously waited (via await) for completion. A small wait will be
   * done between requests. (Default: 1)
   */
  numInitialRequestRetries?: number;

  /**
   * Throw an error if unable to fetch an initial configuration during initialization. (default: true)
   */
  throwOnFailedInitialization?: boolean;
}

/**
 * Client for assigning experiment variations.
 * @public
 */
export class EppoJSClient extends EppoClient {
  // Ensure that the client is instantiated during class loading.
  // Use an empty memory-only configuration store until the `init` method is called,
  // to avoid serving stale data to the user.
  public static instance: EppoJSClient = new EppoJSClient({
    flagConfigurationStore: new MemoryOnlyConfigurationStore(),
  });
  public static initialized = false;

  // Every typed assignment method, and getBanditAction, goes through one of the methods below.

  public getStringAssignmentDetails(
    flagKey: string,
    subjectKey: string,
    subjectAttributes: Record<string, string | number | boolean>,
    defaultValue: string,
  ): IAssignmentDetails<string> {
    EppoJSClient.getAssignmentInitializationCheck();
    return super.getStringAssignmentDetails(flagKey, subjectKey, subjectAttributes, defaultValue);
  }

  public getBooleanAssignmentDetails(
    flagKey: string,
    subjectKey: string,
    subjectAttributes: Record<string, string | number | boolean>,
    defaultValue: boolean,
  ): IAssignmentDetails<boolean> {
    EppoJSClient.getAssignmentInitializationCheck();
    return super.getBooleanAssignmentDetails(flagKey, subjectKey, subjectAttributes, defaultValue);
  }

  public getIntegerAssignmentDetails(
    flagKey: string,
    subjectKey: string,
    subjectAttributes: Record<string, string | number | boolean>,
    defaultValue: number,
  ): IAssignmentDetails<number> {
    EppoJSClient.getAssignmentInitializationCheck();
    return super.getIntegerAssignmentDetails(flagKey, subjectKey, subjectAttributes, defaultValue);
  }

  public getNumericAssignmentDetails(
    flagKey: string,
    subjectKey: string,
    subjectAttributes: Record<string, string | number | boolean>,
    defaultValue: number,
  ): IAssignmentDetails<number> {
    EppoJSClient.getAssignmentInitializationCheck();
    return super.getNumericAssignmentDetails(flagKey, subjectKey, subjectAttributes, defaultValue);
  }

  public getJSONAssignmentDetails(
    flagKey: string,
    subjectKey: string,
    subjectAttributes: Record<string, string | number | boolean>,
    defaultValue: object,
  ): IAssignmentDetails<object> {
    EppoJSClient.getAssignmentInitializationCheck();
    return super.getJSONAssignmentDetails(flagKey, subjectKey, subjectAttributes, defaultValue);
  }

  private static getAssignmentInitializationCheck() {
    if (!EppoJSClient.initialized) {
      console.warn('Eppo SDK assignment requested before init() completed');
    }
  }
}

/**
 * Initializes the Eppo client with configuration parameters.
 * This method should be called once on application startup.
 * @param config - client configuration
 * @public
 */
export async function init(config: IClientConfig): Promise<IEppoClient> {
  await initClient(config);
  EppoJSClient.initialized = true;
  return EppoJSClient.instance;
}

/**
 * Sets up the shared client.
 * @returns the store and request parameters for this config. It is undefined only if the store could
 * not be created and `throwOnFailedInitialization` is false.
 */
async function initClient(config: IClientConfig): Promise<EppoClientParameters | undefined> {
  validateConfig(config);
  let parameters: EppoClientParameters | undefined;
  try {
    // If any existing instances; ensure they are not polling
    if (EppoJSClient.instance) {
      EppoJSClient.instance.stopPolling();
    }

    const configurationStore = new HybridConfigurationStore(
      new MemoryStore<Flag>(),
      new VercelAsyncStore<Flag>(
        config.vercelParams.edgeConfig,
        config.vercelParams.edgeConfigStoreId,
        config.vercelParams.vercelApiToken,
        config.vercelParams.edgeConfigExpirationSeconds,
      ),
    );

    const requestConfiguration: FlagConfigurationRequestParameters = {
      apiKey: config.apiKey,
      sdkName,
      sdkVersion,
      baseUrl: config.baseUrl ?? undefined,
      requestTimeoutMs: config.requestTimeoutMs ?? undefined,
      numInitialRequestRetries: config.numInitialRequestRetries ?? undefined,
      pollAfterSuccessfulInitialization: false,
      pollAfterFailedInitialization: false,
      throwOnFailedInitialization: true, // prefetchConfig must reject if the request fails
      skipInitialPoll: false,
    };

    parameters = {
      flagConfigurationStore: configurationStore,
      configurationRequestParameters: requestConfiguration,
    };

    // The client uses the store's format to decide whether flags are obfuscated, and the format is
    // not saved in Edge Config. This SDK always receives obfuscated flags, so set it here. Without
    // it, every assignment from a saved configuration returns the default value.
    configurationStore.setFormat(FormatEnum.CLIENT);
    await configurationStore.init();
    EppoJSClient.instance.setFlagConfigurationStore(configurationStore);
    EppoJSClient.instance.useNonExpiringInMemoryAssignmentCache();

    EppoJSClient.instance.setLogger(config.assignmentLogger);
    EppoJSClient.instance.setConfigurationRequestParameters(requestConfiguration);

    if (config.vercelParams.vercelFunctionUrl) {
      const isConfigExpired = await configurationStore.isExpired();
      if (isConfigExpired) {
        fetch(config.vercelParams.vercelFunctionUrl);
      }
    }
  } catch (error) {
    console.warn(
      'Eppo SDK encountered an error initializing, assignment calls will return the default value and not be logged',
    );
    if (config.throwOnFailedInitialization ?? true) {
      throw error;
    }
  }
  return parameters;
}

export async function prefetchConfig(config: IClientConfig) {
  const parameters = await initClient(config);
  if (!parameters) {
    throw new Error('Eppo SDK unable to fetch flag configurations because initialization failed');
  }

  // Fetch with a separate client. If the shared client fetched, and another init or prefetchConfig
  // call changed its store before the response arrived, the response would go to the wrong store.
  await new EppoClient(parameters).fetchFlagConfigurations();
}

function validateConfig(config: IClientConfig) {
  validation.validateNotBlank(config.apiKey, 'API key required');
  validation.validateNotBlank(config.vercelParams.edgeConfig, 'EDGE_CONFIG is required');
  validation.validateNotBlank(config.vercelParams.vercelApiToken, 'Vercel api token is required');
  validation.validateNotBlank(
    config.vercelParams.edgeConfigStoreId,
    'Edge Config Store Id is required',
  );
}

/**
 * Used to access a singleton SDK client instance.
 * Use the method after calling init() to initialize the client.
 * @returns a singleton client instance
 * @public
 */
export function getInstance(): IEppoClient {
  return EppoJSClient.instance;
}
