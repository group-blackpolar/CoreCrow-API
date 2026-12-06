import { Readable } from "node:stream";
import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, ListPartsCommand, UploadPartCommand, DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand, HeadObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client, } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { DomainError } from "../shared/errors.js";
const expiresAt = (seconds) => new Date(Date.now() + seconds * 1_000);
const hexToBase64 = (hex) => Buffer.from(hex, "hex").toString("base64");
const base64ToHex = (base64) => Buffer.from(base64, "base64").toString("hex");
export class S3ObjectStorage {
    client;
    bucket;
    purgeVersions;
    signer;
    constructor(client, bucket, purgeVersions = false, signer = client) {
        this.client = client;
        this.bucket = bucket;
        this.purgeVersions = purgeVersions;
        this.signer = signer;
    }
    async signedPut(input) {
        const checksum = hexToBase64(input.checksum);
        const command = new PutObjectCommand({
            Bucket: this.bucket,
            Key: input.key,
            ContentType: input.mime,
            ContentLength: input.size,
            ChecksumSHA256: checksum,
        });
        return {
            url: await getSignedUrl(this.signer, command, { expiresIn: input.ttlSeconds }),
            method: "PUT",
            headers: {
                "content-type": input.mime,
                "content-length": String(input.size),
                "x-amz-checksum-sha256": checksum,
            },
            expiresAt: expiresAt(input.ttlSeconds),
        };
    }
    async signedGet(input) {
        const safeFilename = input.filename.replace(/["\\\r\n]/g, "_");
        const command = new GetObjectCommand({
            Bucket: this.bucket,
            Key: input.key,
            ...(input.versionId ? { VersionId: input.versionId } : {}),
            ResponseContentType: input.mime,
            ResponseContentDisposition: `attachment; filename="${safeFilename}"`,
        });
        return {
            url: await getSignedUrl(this.signer, command, { expiresIn: input.ttlSeconds }),
            method: "GET",
            headers: {},
            expiresAt: expiresAt(input.ttlSeconds),
        };
    }
    async inspect(key, versionId) {
        try {
            const head = await this.client.send(new HeadObjectCommand({
                Bucket: this.bucket,
                Key: key,
                ChecksumMode: "ENABLED",
                ...(versionId ? { VersionId: versionId } : {}),
            }));
            const pinnedVersionId = versionId ?? head.VersionId;
            const prefix = await this.client.send(new GetObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Range: "bytes=0-63",
                ...(pinnedVersionId ? { VersionId: pinnedVersionId } : {}),
            }));
            if (head.ContentLength === undefined || !Number.isSafeInteger(head.ContentLength) || !prefix.Body)
                throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object metadata could not be verified");
            return {
                size: head.ContentLength,
                mime: head.ContentType,
                checksum: head.ChecksumSHA256 ? base64ToHex(head.ChecksumSHA256) : undefined,
                prefix: await prefix.Body.transformToByteArray(),
                versionId: head.VersionId,
                etag: head.ETag,
            };
        }
        catch (error) {
            if (error instanceof DomainError)
                throw error;
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object metadata could not be verified");
        }
    }
    async openPrivateRead(key, versionId) {
        try {
            const object = await this.client.send(new GetObjectCommand({
                Bucket: this.bucket,
                Key: key,
                ...(versionId ? { VersionId: versionId } : {}),
            }));
            if (!object.Body || !(object.Body instanceof Readable))
                throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object stream is unavailable");
            return object.Body;
        }
        catch (error) {
            if (error instanceof DomainError)
                throw error;
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object stream is unavailable");
        }
    }
    async assertImmutableVersioning() {
        try {
            const versioning = await this.client.send(new GetBucketVersioningCommand({ Bucket: this.bucket }));
            if (versioning.Status === "Enabled")
                return;
        }
        catch {
            // Normalize provider/authentication failures to the same fail-closed gate.
        }
        throw new DomainError(503, "IMPORT_STORAGE_IMMUTABILITY_UNAVAILABLE", "Dataset import storage must have object versioning enabled");
    }
    async createMultipart(input) {
        const created = await this.client.send(new CreateMultipartUploadCommand({ Bucket: this.bucket, Key: input.key, ContentType: input.mime }));
        if (!created.UploadId)
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Multipart upload could not be started");
        return { uploadId: created.UploadId };
    }
    async signedPart(input) {
        const command = new UploadPartCommand({ Bucket: this.bucket, Key: input.key, UploadId: input.uploadId, PartNumber: input.partNumber, ContentLength: input.size });
        return {
            url: await getSignedUrl(this.signer, command, { expiresIn: input.ttlSeconds }),
            method: "PUT",
            headers: { "content-length": String(input.size) },
            expiresAt: expiresAt(input.ttlSeconds),
        };
    }
    async listParts(input) {
        const parts = [];
        let marker;
        do {
            const page = await this.client.send(new ListPartsCommand({ Bucket: this.bucket, Key: input.key, UploadId: input.uploadId, PartNumberMarker: marker }));
            for (const part of page.Parts ?? [])
                if (part.PartNumber && part.ETag !== undefined && part.Size !== undefined)
                    parts.push({ partNumber: part.PartNumber, size: part.Size, etag: part.ETag });
            marker = page.IsTruncated ? String(page.NextPartNumberMarker) : undefined;
        } while (marker);
        return parts;
    }
    async completeMultipart(input) {
        await this.client.send(new CompleteMultipartUploadCommand({ Bucket: this.bucket, Key: input.key, UploadId: input.uploadId, MultipartUpload: { Parts: input.parts.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })) } }));
    }
    async abortMultipart(input) {
        await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: input.key, UploadId: input.uploadId }));
    }
    async delete(key) {
        if (!this.purgeVersions) {
            await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
            return;
        }
        // Versioned bucket: a plain delete only adds a marker and keeps the bytes. Remove every version of exactly this key.
        let keyMarker;
        let versionIdMarker;
        do {
            const page = await this.client.send(new ListObjectVersionsCommand({ Bucket: this.bucket, Prefix: key, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker }));
            for (const item of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])])
                if (item.Key === key)
                    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key, ...(item.VersionId ? { VersionId: item.VersionId } : {}) }));
            keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
            versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
        } while (keyMarker);
    }
}
export class UnavailableObjectStorage {
    unavailable() {
        throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object storage is not configured");
    }
    signedPut() { return Promise.reject(this.unavailable()); }
    signedGet() { return Promise.reject(this.unavailable()); }
    inspect() { return Promise.reject(this.unavailable()); }
    openPrivateRead() { return Promise.reject(this.unavailable()); }
    assertImmutableVersioning() { return Promise.reject(this.unavailable()); }
    delete() { return Promise.reject(this.unavailable()); }
    createMultipart() { return Promise.reject(this.unavailable()); }
    signedPart() { return Promise.reject(this.unavailable()); }
    listParts() { return Promise.reject(this.unavailable()); }
    completeMultipart() { return Promise.reject(this.unavailable()); }
    abortMultipart() { return Promise.reject(this.unavailable()); }
}
export function createS3ObjectStorage(configuration) {
    const client = (endpoint) => new S3Client({
        region: configuration.region,
        ...(endpoint ? { endpoint } : {}),
        forcePathStyle: configuration.forcePathStyle === true,
    });
    const internal = client(configuration.endpoint);
    const signer = configuration.publicEndpoint ? client(configuration.publicEndpoint) : internal;
    return new S3ObjectStorage(internal, configuration.bucket, configuration.purgeVersions === true, signer);
}
export class FakeObjectStorage {
    versioningEnabled;
    objects = new Map();
    versions = new Map();
    nextVersion = 1;
    failDelete = false;
    constructor(versioningEnabled = true) {
        this.versioningEnabled = versioningEnabled;
    }
    put(key, value) {
        this.objects.set(key, value);
        if (!this.versioningEnabled)
            return;
        const versionId = `fake-version-${this.nextVersion++}`;
        this.versions.set(`${key}\0${versionId}`, value);
        return versionId;
    }
    async signedPut(input) {
        return { url: `https://storage.invalid/upload/${encodeURIComponent(input.key)}`, method: "PUT", headers: { "content-type": input.mime, "content-length": String(input.size), "x-content-sha256": input.checksum }, expiresAt: expiresAt(input.ttlSeconds) };
    }
    async signedGet(input) {
        if (input.versionId ? !this.versions.has(`${input.key}\0${input.versionId}`) : !this.objects.has(input.key))
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object is unavailable");
        return { url: `https://storage.invalid/read/${encodeURIComponent(input.key)}${input.versionId ? `?versionId=${encodeURIComponent(input.versionId)}` : ""}`, method: "GET", headers: {}, expiresAt: expiresAt(input.ttlSeconds) };
    }
    async inspect(key, versionId) {
        const object = versionId ? this.versions.get(`${key}\0${versionId}`) : this.objects.get(key);
        if (!object)
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object is unavailable");
        const latestVersionId = versionId ?? (this.versioningEnabled
            ? [...this.versions.keys()].reverse().find((candidate) => candidate.startsWith(`${key}\0`))?.slice(key.length + 1)
            : undefined);
        return {
            size: object.bytes.byteLength,
            mime: object.mime,
            checksum: object.checksum,
            prefix: object.bytes.slice(0, 64),
            versionId: latestVersionId,
            etag: object.checksum,
        };
    }
    async openPrivateRead(key, versionId) {
        const object = versionId ? this.versions.get(`${key}\0${versionId}`) : this.objects.get(key);
        if (!object)
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Object is unavailable");
        return Readable.from([object.bytes]);
    }
    async assertImmutableVersioning() {
        if (!this.versioningEnabled)
            throw new DomainError(503, "IMPORT_STORAGE_IMMUTABILITY_UNAVAILABLE", "Dataset import storage must have object versioning enabled");
    }
    uploads = new Map();
    nextUpload = 1;
    async createMultipart(input) {
        const uploadId = `fake-upload-${this.nextUpload++}`;
        this.uploads.set(uploadId, { key: input.key, mime: input.mime, parts: new Map() });
        return { uploadId };
    }
    async signedPart(input) {
        return { url: `https://storage.invalid/upload/${encodeURIComponent(input.key)}?uploadId=${input.uploadId}&partNumber=${input.partNumber}`, method: "PUT", headers: {}, expiresAt: expiresAt(input.ttlSeconds) };
    }
    /** Test helper standing in for the browser's PUT of one part. */
    putPart(uploadId, partNumber, bytes) { this.uploads.get(uploadId).parts.set(partNumber, bytes); }
    async listParts(input) {
        const upload = this.uploads.get(input.uploadId);
        if (!upload)
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Upload is unavailable");
        return [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([partNumber, bytes]) => ({ partNumber, size: bytes.byteLength, etag: `etag-${partNumber}` }));
    }
    async completeMultipart(input) {
        const upload = this.uploads.get(input.uploadId);
        if (!upload)
            throw new DomainError(503, "OBJECT_STORAGE_UNAVAILABLE", "Upload is unavailable");
        const bytes = Buffer.concat(input.parts.map((part) => upload.parts.get(part.partNumber)));
        this.put(upload.key, { bytes, mime: upload.mime, checksum: "" });
        this.uploads.delete(input.uploadId);
    }
    async abortMultipart(input) { this.uploads.delete(input.uploadId); }
    async delete(key) {
        if (this.failDelete)
            throw new DomainError(503, "OBJECT_DELETE_PENDING", "Object is inaccessible but physical deletion is pending");
        this.objects.delete(key);
        for (const entry of [...this.versions.keys()])
            if (entry.startsWith(`${key}\0`))
                this.versions.delete(entry);
    }
}
