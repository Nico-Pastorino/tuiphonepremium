import { randomUUID } from "crypto"
import sharp from "sharp"

import { SiteConfigService, supabaseAdmin, SITE_CONFIG_TABLE_NOT_FOUND } from "@/lib/supabase-admin"
import type { Json } from "@/types/database"
import type { ImageLibraryItem } from "@/types/image-library"

const IMAGE_LIBRARY_KEY = "image-library"
const DEFAULT_BUCKET = "image-library"
const MAX_SOURCE_UPLOAD_BYTES = 8 * 1024 * 1024
const MAX_OPTIMIZED_UPLOAD_BYTES = 300 * 1024
const MAX_IMAGE_WIDTH = 1400
const THUMBNAIL_WIDTH = 300
const THUMBNAIL_QUALITY = 68

const getBucketName = () => process.env.SUPABASE_IMAGE_LIBRARY_BUCKET || DEFAULT_BUCKET

const slugify = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")

const ensureStorageBucket = async () => {
  if (!supabaseAdmin) {
    throw new Error("Admin client not configured")
  }

  const bucket = getBucketName()
  const { data, error } = await supabaseAdmin.storage.getBucket(bucket)

  if (error && error.message && !error.message.toLowerCase().includes("not found")) {
    throw error
  }

  if (data) {
    return bucket
  }

  const { error: createError } = await supabaseAdmin.storage.createBucket(bucket, {
    public: true,
  })

  if (createError && !createError.message.toLowerCase().includes("exists")) {
    throw createError
  }

  return bucket
}

export type UploadResult =
  | { success: true; item: ImageLibraryItem }
  | { success: false; error: Error }

const parseDataUrl = (dataUrl: string) => {
  const match = dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,(.*)$/i)
  if (!match) {
    throw new Error("Formato de imagen invalido")
  }
  const contentType = match[1]
  const base64Data = match[2]
  const buffer = Buffer.from(base64Data, "base64")
  if (buffer.byteLength > MAX_SOURCE_UPLOAD_BYTES) {
    throw new Error("La imagen original excede el tamaño máximo permitido (8MB)")
  }
  const extension = contentType.split("/")[1]?.split("+")[0] || "png"
  return { buffer, contentType, extension }
}

const optimizeImage = async (
  buffer: Buffer,
  contentType: string,
  extension: string,
): Promise<{ buffer: Buffer; contentType: string; extension: string }> => {
  try {
    const metadata = await sharp(buffer).metadata()
    let targetWidth = Math.min(metadata.width ?? MAX_IMAGE_WIDTH, MAX_IMAGE_WIDTH)
    let quality = 78
    let optimizedBuffer = buffer

    while (true) {
      optimizedBuffer = await sharp(buffer)
        .rotate()
        .resize({ width: targetWidth, withoutEnlargement: true })
        .webp({ quality })
        .toBuffer()

      if (optimizedBuffer.byteLength <= MAX_OPTIMIZED_UPLOAD_BYTES) {
        break
      }

      if (quality > 56) {
        quality -= 6
        continue
      }

      if (targetWidth > 900) {
        targetWidth -= 150
        continue
      }

      throw new Error("La imagen optimizada excede el tamaño máximo permitido (300KB)")
    }

    return { buffer: optimizedBuffer, contentType: "image/webp", extension: "webp" }
  } catch (error) {
    if (error instanceof Error && error.message.includes("300KB")) {
      throw error
    }
    console.warn("No se pudo optimizar la imagen para la biblioteca. Se utilizara el archivo original.", error)
    if (buffer.byteLength > MAX_OPTIMIZED_UPLOAD_BYTES) {
      throw new Error("La imagen no pudo comprimirse por debajo de 300KB")
    }
    return { buffer, contentType, extension }
  }
}

const sanitizeItem = (raw: unknown): ImageLibraryItem | null => {
  if (!raw || typeof raw !== "object") {
    return null
  }

  const id = "id" in raw && typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : randomUUID()
  const label = "label" in raw && typeof raw.label === "string" ? raw.label.trim() : "Imagen"
  const category =
    "category" in raw && typeof raw.category === "string" && raw.category.trim().length > 0
      ? raw.category.trim()
      : "general"
  const url =
    "url" in raw && typeof raw.url === "string" && raw.url.trim().length > 0
      ? raw.url.trim()
      : null
  if (!url) {
    return null
  }
  const createdAt =
    "createdAt" in raw && typeof raw.createdAt === "string" && raw.createdAt.trim().length > 0
      ? raw.createdAt
      : new Date().toISOString()
  const storagePath =
    "storagePath" in raw && typeof raw.storagePath === "string" && raw.storagePath.trim().length > 0
      ? raw.storagePath.trim()
      : undefined

  return {
    id,
    label: label || "Imagen",
    category,
    url,
    createdAt,
    storagePath,
  }
}

const sanitizeCollection = (raw: unknown): ImageLibraryItem[] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const result: ImageLibraryItem[] = []
  raw.forEach((item) => {
    const sanitized = sanitizeItem(item)
    if (sanitized) {
      result.push(sanitized)
    }
  })
  return result
}

const buildPublicUrl = (bucket: string, path: string): string => {
  if (!supabaseAdmin) {
    throw new Error("Admin client not configured")
  }
  const { data } = supabaseAdmin.storage.from(bucket).getPublicUrl(path)
  return data.publicUrl
}

export const getImageLibrary = async (): Promise<ImageLibraryItem[]> => {
  const result = await SiteConfigService.getConfigByKey(IMAGE_LIBRARY_KEY)

  if (result.error) {
    if (result.error instanceof Error) {
      if (result.error.message === "Admin client not configured") {
        throw result.error
      }
      if (result.error.message === SITE_CONFIG_TABLE_NOT_FOUND) {
        return []
      }
    }
    throw result.error instanceof Error
      ? result.error
      : new Error("Error al obtener la biblioteca de imagenes")
  }

  return sanitizeCollection(result.data?.value)
}

const saveImageLibrary = async (items: ImageLibraryItem[]) => {
  const payload = items.map(({ id, label, category, url, createdAt, storagePath }) => ({
    id,
    label,
    category,
    url,
    createdAt,
    storagePath,
  }))
  const result = await SiteConfigService.upsertConfig(IMAGE_LIBRARY_KEY, payload as Json)
  if (result.error) {
    throw result.error instanceof Error
      ? result.error
      : new Error("No se pudo guardar la biblioteca de imagenes")
  }
  return items
}

export const addImageToLibrary = async (
  params: { dataUrl: string; label: string; category: string },
): Promise<ImageLibraryItem> => {
  if (!supabaseAdmin) {
    throw new Error("Admin client not configured")
  }

  const bucket = await ensureStorageBucket()

  const parsed = parseDataUrl(params.dataUrl)
  const { buffer, contentType, extension } = await optimizeImage(parsed.buffer, parsed.contentType, parsed.extension)
  const thumbnailBuffer = await sharp(parsed.buffer)
    .rotate()
    .resize({ width: THUMBNAIL_WIDTH, withoutEnlargement: true })
    .webp({ quality: THUMBNAIL_QUALITY })
    .toBuffer()
  const categorySlug = slugify(params.category || "general") || "general"
  const id = randomUUID()
  const filePath = `${categorySlug}/${id}.${extension}`
  const thumbnailPath = `${categorySlug}/${id}_thumb.webp`

  const { error: uploadError } = await supabaseAdmin.storage.from(bucket).upload(filePath, buffer, {
    contentType,
    upsert: false,
    cacheControl: "public, max-age=31536000, immutable",
  })

  if (uploadError) {
    throw uploadError
  }

  try {
    const { error: thumbnailUploadError } = await supabaseAdmin.storage.from(bucket).upload(thumbnailPath, thumbnailBuffer, {
      contentType: "image/webp",
      upsert: false,
      cacheControl: "public, max-age=31536000, immutable",
    })

    if (thumbnailUploadError) {
      throw thumbnailUploadError
    }
  } catch (error) {
    const { error: cleanupError } = await supabaseAdmin.storage.from(bucket).remove([filePath, thumbnailPath])
    if (cleanupError) {
      console.warn("No se pudieron limpiar los archivos de imagen tras fallar la miniatura:", cleanupError)
    }
    throw error
  }

  const publicUrl = buildPublicUrl(bucket, filePath)
  const createdAt = new Date().toISOString()

  const newItem: ImageLibraryItem = {
    id,
    label: params.label.trim() || "Imagen",
    category: params.category.trim() || "general",
    url: publicUrl,
    createdAt,
    storagePath: filePath,
  }

  try {
    const library = await getImageLibrary()
    library.push(newItem)
    await saveImageLibrary(library)
  } catch (error) {
    const { error: cleanupError } = await supabaseAdmin.storage.from(bucket).remove([filePath, thumbnailPath])
    if (cleanupError) {
      console.warn("No se pudieron limpiar los archivos de imagen tras fallar el guardado:", cleanupError)
    }
    throw error
  }

  return newItem
}

export const removeImageFromLibrary = async (id: string): Promise<ImageLibraryItem[]> => {
  if (!supabaseAdmin) {
    throw new Error("Admin client not configured")
  }

  const bucket = await ensureStorageBucket()
  const library = await getImageLibrary()
  const target = library.find((item) => item.id === id)
  if (!target) {
    return library
  }

  if (target.storagePath) {
    const fileName = target.storagePath.split("/").pop() ?? target.storagePath
    const extensionIndex = fileName.lastIndexOf(".")
    const baseName = extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName
    const thumbnailPath = target.storagePath.replace(/[^/]+$/, `${baseName}_thumb.webp`)
    const { error: deleteError } = await supabaseAdmin.storage.from(bucket).remove([target.storagePath, thumbnailPath])
    if (deleteError) {
      console.warn("No se pudo eliminar el archivo de almacenamiento:", deleteError)
    }
  }

  const filtered = library.filter((item) => item.id !== id)
  await saveImageLibrary(filtered)
  return filtered
}

