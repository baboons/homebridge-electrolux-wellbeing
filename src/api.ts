import axios, {
  isAxiosError,
  type AxiosInstance,
  type InternalAxiosRequestConfig,
} from 'axios';

const BASE_URL = 'https://api.delta.electrolux.com/api';
const CLIENT_TOKEN_URL =
  'https://electrolux-wellbeing-client.vercel.app/api/mu52m5PR9X';

// HomeKit gives up on a write after roughly 10 seconds.
const REQUEST_TIMEOUT_MS = 9 * 1000;

// The API is known to answer with 400 as well as 401 for expired tokens.
const EXPIRED_TOKEN_STATUSES = [400, 401];

export interface Credentials {
  username: string;
  password: string;
}

interface TokenResponse {
  accessToken?: string;
}

interface RetryableRequestConfig extends InternalAxiosRequestConfig {
  isRetry?: boolean;
}

export async function createClient(
  credentials: Credentials,
): Promise<AxiosInstance> {
  let authorization = await login(credentials);
  let pendingLogin: Promise<void> | undefined;

  const client = axios.create({
    baseURL: BASE_URL,
    timeout: REQUEST_TIMEOUT_MS,
    headers: { 'Content-Type': 'application/json' },
  });

  client.interceptors.request.use((config) => {
    config.headers.set('Authorization', authorization);
    return config;
  });

  client.interceptors.response.use(undefined, async (error: unknown) => {
    if (!isAxiosError(error) || !error.config || !error.response) {
      throw error;
    }

    const config: RetryableRequestConfig = error.config;
    if (
      config.isRetry ||
      !EXPIRED_TOKEN_STATUSES.includes(error.response.status)
    ) {
      throw error;
    }

    // Requests failing at the same time share a single login, and requests that
    // were sent before another one renewed the token only need to be retried.
    if (config.headers.get('Authorization') === authorization) {
      pendingLogin ??= login(credentials)
        .then((renewed) => {
          authorization = renewed;
        })
        .finally(() => {
          pendingLogin = undefined;
        });
      await pendingLogin;
    }

    config.isRetry = true;
    return client.request(config);
  });

  return client;
}

/**
 * Logs in and returns the value for the `Authorization` header. The client
 * token expires as well, so a new one is requested for every login.
 */
async function login({ username, password }: Credentials): Promise<string> {
  const clientToken = await axios.get<TokenResponse>(CLIENT_TOKEN_URL, {
    timeout: REQUEST_TIMEOUT_MS,
  });

  const response = await axios.post<TokenResponse>(
    `${BASE_URL}/Users/Login`,
    { Username: username, password },
    {
      timeout: REQUEST_TIMEOUT_MS,
      headers: { Authorization: bearer(clientToken.data) },
    },
  );

  return bearer(response.data);
}

function bearer({ accessToken }: TokenResponse): string {
  if (!accessToken) {
    throw new Error('Authentication response is missing an access token');
  }

  return `Bearer ${accessToken}`;
}

/**
 * Describes an error for logging. Axios errors must never be logged as is since
 * they contain the request, including the user's password and access token.
 */
export function formatError(error: unknown): string {
  if (isAxiosError(error)) {
    const method = error.config?.method?.toUpperCase() ?? 'request';
    return `${error.message} (${method} ${error.config?.url ?? 'unknown url'})`;
  }

  return error instanceof Error ? error.message : String(error);
}
