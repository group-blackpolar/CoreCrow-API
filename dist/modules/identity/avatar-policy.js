import { fail } from "../../shared/errors.js";
import { validateAssetDeclaration } from "../../infrastructure/asset-policy.js";
export const AVATAR_MIMES = ["image/jpeg", "image/png", "image/webp"];
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const extension = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
/** Avatars are a strict subset of the asset rules: JPEG/PNG/WebP only, at most 2 MiB (or the configured image cap if lower). */
export function validateAvatarDeclaration(input, config) {
    if (!AVATAR_MIMES.includes(input.mime))
        fail(422, "ASSET_MIME_NOT_ALLOWED", "Avatar must be a JPEG, PNG or WebP image");
    return validateAssetDeclaration({ ...input, filename: `avatar.${extension[input.mime]}` }, { ...config, maximumBytes: { ...config.maximumBytes, image: Math.min(config.maximumBytes.image, AVATAR_MAX_BYTES) } });
}
