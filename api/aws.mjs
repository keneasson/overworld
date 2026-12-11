// What sync needs from AWS once deployed: the GitHub App's private key and webhook secret, read from SSM
// Parameter Store (SecureString, free tier) and kept in memory, and one-off EventBridge schedules that
// wake the worker for a retry, each deleting itself once it has run. Nothing here runs while idle.

const once = (fn) => {
  let p = null;
  return () => (p ??= fn().catch((err) => ((p = null), Promise.reject(err))));
};

// The key shared config's values are sealed under (#688 CONF-05): AWS KMS makes a data key per save and opens it again, only for
// the context it was made with. Off without KMS_KEY_ID. Nothing here runs while idle.
export function awsKms(env = process.env) {
  const KeyId = env.KMS_KEY_ID;
  const client = once(async () => new (await import('@aws-sdk/client-kms')).KMSClient({}));
  const context = (c) => ({ project: c.project, environment: c.environment, entry: c.entry });
  return {
    enabled: Boolean(KeyId),
    async generateDataKey(c) {
      const { KMSClient, GenerateDataKeyCommand } = await import('@aws-sdk/client-kms');
      const res = await (await client()).send(new GenerateDataKeyCommand({ KeyId, KeySpec: 'AES_256', EncryptionContext: context(c) }));
      return { plaintext: Buffer.from(res.Plaintext), encrypted: Buffer.from(res.CiphertextBlob) };
    },
    async decrypt(encrypted, c) {
      const { DecryptCommand } = await import('@aws-sdk/client-kms');
      const res = await (await client()).send(new DecryptCommand({ KeyId, CiphertextBlob: encrypted, EncryptionContext: context(c) }));
      return Buffer.from(res.Plaintext);
    },
  };
}

export function awsSync(env = process.env) {
  const prefix = env.GITHUB_APP_SSM_PREFIX;
  const parameter = (name) =>
    once(async () => {
      const { SSMClient, GetParameterCommand } = await import('@aws-sdk/client-ssm');
      const res = await new SSMClient({}).send(new GetParameterCommand({ Name: `${prefix}/${name}`, WithDecryption: true }));
      return res.Parameter.Value;
    });

  let functionArn = env.SYNC_FUNCTION_ARN ?? null;
  /** A one-off schedule that runs drain(projectId) at `at`. Booking it again moves it. */
  async function schedule(projectId, at) {
    if (!functionArn || !env.SCHEDULER_ROLE_ARN) throw new Error('No function ARN or scheduler role to book a retry with');
    const { SchedulerClient, CreateScheduleCommand, UpdateScheduleCommand } = await import('@aws-sdk/client-scheduler');
    const input = {
      Name: `${env.SCHEDULE_PREFIX}-sync-${projectId}`.slice(0, 64),
      ScheduleExpression: `at(${new Date(Math.max(Date.parse(at), Date.now() + 60_000)).toISOString().slice(0, 19)})`,
      ScheduleExpressionTimezone: 'UTC',
      FlexibleTimeWindow: { Mode: 'OFF' },
      ActionAfterCompletion: 'DELETE',
      Target: { Arn: functionArn, RoleArn: env.SCHEDULER_ROLE_ARN, Input: JSON.stringify({ overworld: 'drain', projectId }) },
    };
    const client = new SchedulerClient({});
    try {
      await client.send(new CreateScheduleCommand(input));
    } catch (err) {
      if (err.name !== 'ConflictException') throw err;
      await client.send(new UpdateScheduleCommand(input));
    }
  }

  return {
    enabled: Boolean(prefix && env.GITHUB_APP_ID && env.GITHUB_INSTALLATION_ID),
    app: { appId: env.GITHUB_APP_ID, installationId: env.GITHUB_INSTALLATION_ID, slug: env.GITHUB_APP_SLUG, privateKey: parameter('private-key') },
    webhookSecret: parameter('webhook-secret'),
    schedule,
    /** The Lambda knows its own ARN only once it runs: schedules point back at it. */
    seenFunction: (arn) => (functionArn ??= arn?.split(':').slice(0, 7).join(':') ?? null),
  };
}

// Sign-in with GitHub (#52), once deployed with it: the Cognito pool the stack made, the GitHub OAuth App's client id, and two
// secrets in SSM (the OAuth App's client secret and the bridge secret, put there once by scripts/sign-in-secrets.mjs). Cognito's
// own client secret is read from Cognito. Each secret is read once and kept in memory, never logged. Without the client id,
// sign-in is off and the access key stays the way in.
export function awsSignIn(env = process.env) {
  const prefix = env.SIGN_IN_SSM_PREFIX;
  const enabled = Boolean(prefix && env.SIGN_IN_POOL_ID && env.SIGN_IN_CLIENT_ID && env.SIGN_IN_GITHUB_CLIENT_ID);
  const parameter = (name) =>
    once(async () => {
      const { SSMClient, GetParameterCommand } = await import('@aws-sdk/client-ssm');
      const res = await new SSMClient({}).send(new GetParameterCommand({ Name: `${prefix}/${name}`, WithDecryption: true }));
      return res.Parameter.Value;
    });
  const poolSecret = once(async () => {
    const { CognitoIdentityProviderClient, DescribeUserPoolClientCommand } = await import('@aws-sdk/client-cognito-identity-provider');
    const res = await new CognitoIdentityProviderClient({}).send(new DescribeUserPoolClientCommand({ UserPoolId: env.SIGN_IN_POOL_ID, ClientId: env.SIGN_IN_CLIENT_ID }));
    return res.UserPoolClient.ClientSecret;
  });
  return {
    enabled,
    baseUrl: env.SIGN_IN_BASE_URL || null,
    pool: { userPoolId: env.SIGN_IN_POOL_ID, clientId: env.SIGN_IN_CLIENT_ID, clientSecret: poolSecret },
    github: { clientId: env.SIGN_IN_GITHUB_CLIENT_ID, clientSecret: parameter('github-client-secret') },
    bridgeSecret: parameter('bridge-secret'),
    allowed: allowedLogins(env.SIGN_IN_ALLOWED),
  };
}

/** GitHub logins let in, until the store decides who may reach a project (#56): "ada, bob" -> person => boolean. */
export function allowedLogins(list = '') {
  const logins = new Set(String(list ?? '').split(/[\s,]+/).map((l) => l.trim().toLowerCase()).filter(Boolean));
  return (person) => Boolean(person?.profile?.login && logins.has(String(person.profile.login).toLowerCase()));
}

/**
 * Sending to live connections (#572 LIVE-16) through API Gateway's management API, at LIVE_ENDPOINT. Null when the stack has no
 * live connection. A connection that has closed throws with `gone: true`.
 */
export function liveSender(env = process.env) {
  if (!env.LIVE_ENDPOINT) return null;
  const client = once(async () => {
    const { ApiGatewayManagementApiClient } = await import('@aws-sdk/client-apigatewaymanagementapi');
    return new ApiGatewayManagementApiClient({ endpoint: env.LIVE_ENDPOINT });
  });
  return async (connId, message) => {
    const { PostToConnectionCommand } = await import('@aws-sdk/client-apigatewaymanagementapi');
    try {
      await (await client()).send(new PostToConnectionCommand({ ConnectionId: connId, Data: Buffer.from(JSON.stringify(message)) }));
    } catch (err) {
      if (err?.name === 'GoneException' || err?.$metadata?.httpStatusCode === 410) throw Object.assign(new Error('Connection closed'), { gone: true });
      throw err;
    }
  };
}
