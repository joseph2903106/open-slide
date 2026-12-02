import { readFile } from 'node:fs/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';

const prefix = 'openslide/';
const region = process.env.AWS_REGION || 'ap-northeast-1';
const timeout = () => ({ abortSignal: AbortSignal.timeout(12_000) });
const status = (error) => error.$metadata?.httpStatusCode;

export async function loadConfig() {
  const bundled = await readFile(new URL('../amplify-config.json', import.meta.url), 'utf8')
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === 'ENOENT') return {};
      throw error;
    });
  const secretId = process.env.OPEN_SLIDE_CONFIG_SECRET_ID || bundled.configSecretId;
  if (!secretId) throw new Error('OPEN_SLIDE_CONFIG_SECRET_ID is required');
  const secrets = new SecretsManagerClient({ region });
  const { SecretString } = await secrets.send(
    new GetSecretValueCommand({ SecretId: secretId }),
    timeout(),
  );
  return JSON.parse(SecretString);
}

export function createStore(bucket, client = new S3Client({ region })) {
  const send = (command) => client.send(command, timeout());
  const address = (key) => ({ Bucket: bucket, Key: prefix + key });

  async function object(key, range) {
    try {
      return await send(new GetObjectCommand({ ...address(key), Range: range }));
    } catch (error) {
      if (error.name === 'NoSuchKey' || status(error) === 404) return null;
      if (status(error) === 416) return { unsatisfiable: true };
      throw error;
    }
  }

  return {
    object,
    async read(key) {
      const result = await object(key);
      if (!result) return null;
      return { value: JSON.parse(await result.Body.transformToString()), etag: result.ETag };
    },
    async put(key, value, expected) {
      try {
        await send(
          new PutObjectCommand({
            ...address(key),
            Body: JSON.stringify(value),
            ContentType: 'application/json',
            ...(expected ? { IfMatch: expected } : { IfNoneMatch: '*' }),
          }),
        );
        return true;
      } catch (error) {
        if ([409, 412].includes(status(error))) return false;
        throw error;
      }
    },
    async putAsset(key, body) {
      await send(new PutObjectCommand({ ...address(key), Body: body, IfNoneMatch: '*' }));
    },
    async remove(key) {
      await send(new DeleteObjectCommand(address(key)));
    },
    async list(key) {
      const keys = [];
      let cursor;
      do {
        const response = await send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: prefix + key,
            ContinuationToken: cursor,
          }),
        );
        keys.push(...(response.Contents ?? []).map(({ Key }) => Key.slice(prefix.length)));
        cursor = response.IsTruncated ? response.NextContinuationToken : undefined;
      } while (cursor);
      return keys;
    },
    presign(key, size) {
      return createPresignedPost(client, {
        ...address(key),
        Conditions: [['content-length-range', size, size]],
        Expires: 5 * 60,
      });
    },
  };
}

export function createMailer(sender, client = new SESv2Client({ region })) {
  return (email, url) =>
    client.send(
      new SendEmailCommand({
        FromEmailAddress: sender,
        Destination: { ToAddresses: [email] },
        Content: {
          Simple: {
            Subject: { Data: 'Open Slide 登入連結', Charset: 'UTF-8' },
            Body: {
              Text: {
                Data: `請在 10 分鐘內開啟連結並確認登入。\n\n${url}\n\n如果你沒有提出申請，可以忽略這封信。`,
                Charset: 'UTF-8',
              },
            },
          },
        },
      }),
      timeout(),
    );
}
