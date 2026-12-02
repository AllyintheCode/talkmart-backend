import { getCache, setCache, delCachePattern } from "../config/redis.js";
import mongoose from "mongoose";
import Video from "../models/Video.js";
import path from "path";
import fs from "fs";
import Category from "../models/Category.js";
import { deleteFromR2 } from "../services/r2Upload.service.js";
import { getVideoDuration } from "../services/compress.service.js";
import { enqueueVideoProcessing, getQueueStats } from "../services/videoProcessing.service.js";
import User from "../models/User.js";

// Admin tərəfindən bloklanmış provider-lərin ID-ləri (feed/explore-da görünməsin).
// 30 saniyə keşlənir, ona görə blok ən çox 30 saniyə gec qüvvəyə minir.
const getBlockedProviderIds = async () => {
  const key = "blocked:providers";
  let ids = await getCache(key);
  if (!ids) {
    const users = await User.find({ isBlocked: true, role: "provider" }).select("_id").lean();
    ids = users.map((u) => String(u._id));
    await setCache(key, ids, 30);
  }
  return ids.map((id) => new mongoose.Types.ObjectId(id));
};

// POST /api/videos/upload
export const createVideo = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "MISSING_FILE", message: "Video fayl tələb olunur." });
    }

    const { description, price, title, categoryId } = req.body;

    if (!categoryId) {
      return res.status(400).json({ error: "MISSING_CATEGORY", message: "Kateqoriya seçimi tələb olunur." });
    }

    if (!description || description.trim() === "") {
      return res.status(400).json({ error: "MISSING_DESCRIPTION", message: "Açıqlama tələb olunur." });
    }

    if (price === undefined || price === null || price === "") {
      return res.status(400).json({ error: "MISSING_PRICE", message: "Qiymət tələb olunur." });
    }

    const parsedPrice = parseFloat(price);
    if (isNaN(parsedPrice) || parsedPrice < 0) {
      return res.status(400).json({ error: "INVALID_PRICE", message: "Qiymət düzgün deyil." });
    }

    // Video faylının uzantısını təyin et
    const originalExt = path.extname(req.file.originalname).toLowerCase() || ".mp4";

    // Multer diskStorage artıq faylı diskə yazıb (RAM-ı doldurmur)
    const tempFilePath = req.file.path;

    // Videonun uzunluğunu yoxla (Maks 5 dəqiqə = 300 saniyə)
    let duration = 0;
    try {
      duration = await getVideoDuration(tempFilePath, originalExt);
      if (duration > 300) {
        try { fs.unlinkSync(tempFilePath); } catch (_) {}
        return res.status(400).json({ error: "VIDEO_TOO_LONG", message: "Videonun uzunluğu 5 dəqiqədən artıq ola bilməz." });
      }
    } catch (durErr) {
      console.warn("Video uzunluğu yoxlanıla bilmədi:", durErr.message);
    }

    // Kateqoriyanı tap
    const category = await Category.findById(categoryId);
    if (!category) {
      try { if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath); } catch (_) {}
      return res.status(404).json({ error: "CATEGORY_NOT_FOUND", message: "Seçilmiş kateqoriya tapılmadı." });
    }

    // ✅ DB-də qeyd yarat və FFMPEG + AI queue-suna ver
    const video = await Video.create({
      providerId: req.user._id,
      categoryId,
      title: title?.trim() || "",
      description: description.trim(),
      price: parsedPrice,
      videoUrl: "",       
      publicId: "",       
      thumbnail: "",
      duration: Math.round(duration || 0),
      moderationStatus: "pending", 
      aiFeedback: "",
      aiConfidence: 0,
      processingStatus: "queued",
      status: "inactive", 
    });

    // FFMPEG sıxışdırma, R2 upload və AI Moderasiyası eyni vaxtda başlayır
    enqueueVideoProcessing({
      videoId: video._id,
      tempFilePath,
      originalExt,
      categoryName: category.name,
      duration: Math.round(duration || 0),
      title: video.title,
      description: video.description,
    });

    const queueStats = getQueueStats();

    return res.status(201).json({
      success: true,
      message: "Video uğurla yükləndi və emal növbəsinə əlavə edildi.",
      video: {
        _id: video._id,
        providerId: video.providerId,
        categoryId: video.categoryId,
        title: video.title,
        description: video.description,
        price: video.price,
        processingStatus: video.processingStatus,
        moderationStatus: video.moderationStatus,
        status: video.status,
      },
      queue: {
        position: queueStats.queued,
        running: queueStats.running,
      }
    });
  } catch (err) {
    console.error("createVideo error:", err);
    if (err.name === "TimeoutError" || err.message?.includes("timeout")) {
      return res.status(408).json({ error: "NETWORK_ERROR", message: "Bağlantı zaman aşımına uğraudı." });
    }
    return res.status(500).json({ error: "SERVER_ERROR", message: "Server xətası baş verdi. Zəhmət olmasa yenidən cəhd edin." });
  }
};

// GET /api/videos/my-videos
export const getMyVideos = async (req, res) => {
  try {
    const videos = await Video.find({ providerId: req.user._id }).sort({
      createdAt: -1,
    });

    return res.status(200).json({
      success: true,
      count: videos.length,
      videos,
    });
  } catch (err) {
    console.error("getMyVideos error:", err);
    return res.status(500).json({ message: "Server xətası." });
  }
};

// PATCH /api/videos/:id — provider öz videosunun məlumatlarını redaktə edir
// Başlıq/açıqlama/qiymət dəyişəndə video aktiv qalır. Kateqoriya dəyişəndə video
// yenidən admin təsdiqinə ("review") göndərilir.
export const updateVideo = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ error: "NOT_FOUND", message: "Video tapılmadı." });
    }

    const { title, description, price, categoryId } = req.body || {};
    if ([title, description, price, categoryId].every((v) => v === undefined)) {
      return res.status(400).json({ error: "NOTHING_TO_UPDATE", message: "Dəyişdiriləcək məlumat göndərilməyib." });
    }

    if (title !== undefined && typeof title !== "string") {
      return res.status(400).json({ error: "INVALID_TITLE", message: "Başlıq düzgün deyil." });
    }
    if (description !== undefined && (typeof description !== "string" || !description.trim())) {
      return res.status(400).json({ error: "MISSING_DESCRIPTION", message: "Açıqlama boş ola bilməz." });
    }

    let parsedPrice;
    if (price !== undefined) {
      parsedPrice = Number(price);
      if (String(price).trim() === "" || !Number.isFinite(parsedPrice) || parsedPrice < 0) {
        return res.status(400).json({ error: "INVALID_PRICE", message: "Qiymət düzgün deyil." });
      }
    }

    const video = await Video.findOne({ _id: id, providerId: req.user._id });
    if (!video) {
      return res.status(404).json({ error: "NOT_FOUND", message: "Video tapılmadı." });
    }
    // Emal bitməyibsə, emal servisi sənədi sonradan yeniləyəcək
    if (!video.videoUrl) {
      return res.status(409).json({ error: "VIDEO_NOT_READY", message: "Video hələ emal olunur və ya emal uğursuz olub." });
    }

    if (categoryId !== undefined) {
      if (typeof categoryId !== "string" || !mongoose.isValidObjectId(categoryId)) {
        return res.status(400).json({ error: "INVALID_CATEGORY", message: "Kateqoriya ID formatı yanlışdır." });
      }
      if (!(await Category.exists({ _id: categoryId, status: "active" }))) {
        return res.status(404).json({ error: "CATEGORY_NOT_FOUND", message: "Seçilmiş kateqoriya tapılmadı." });
      }
    }

    // Yalnız kateqoriya dəyişikliyi təsdiq tələb edir
    const needsReview = categoryId !== undefined && categoryId !== String(video.categoryId);

    if (title !== undefined) video.title = title.trim();
    if (description !== undefined) video.description = description.trim();
    if (parsedPrice !== undefined) video.price = parsedPrice;
    if (categoryId !== undefined) video.categoryId = categoryId;

    if (needsReview) {
      video.moderationStatus = "review";
      video.status = "inactive";
      video.adminFeedback = "";
    }

    await video.save();
    await delCachePattern("feed:*");
    await delCachePattern("categories:top:*");

    return res.status(200).json({
      success: true,
      message: needsReview
        ? "Video yeniləndi və yenidən təsdiqə göndərildi."
        : "Video yeniləndi.",
      requiresReview: needsReview,
      video,
    });
  } catch (err) {
    console.error("updateVideo error:", err);
    return res.status(500).json({ error: "SERVER_ERROR", message: "Server xətası." });
  }
};

// DELETE /api/videos/:id
export const deleteVideo = async (req, res) => {
  try {
    const video = await Video.findOne({
      _id: req.params.id,
      providerId: req.user._id,
    });

    if (!video) {
      return res.status(404).json({ message: "Video tapılmadı." });
    }

    // R2-dən video faylını sil
    await deleteFromR2(video.publicId);

    // Əgər thumbnail varsa onu da sil
    if (video.thumbnail) {
      // Thumbnail key-ni URL-dən çıxar
      try {
        const thumbUrl = new URL(video.thumbnail);
        const thumbKey = thumbUrl.pathname.replace(/^\//, "");
        await deleteFromR2(thumbKey);
      } catch (_) {
        // thumbnail URL parse olunmazsa keç
      }
    }

    await video.deleteOne();
    await delCachePattern("feed:*");
    await delCachePattern("categories:top:*");

    return res.status(200).json({
      success: true,
      message: "Video silindi.",
    });
  } catch (err) {
    console.error("deleteVideo error:", err);
    return res.status(500).json({ message: "Server xətası." });
  }
};

// ============================
// PUBLIC / EXPLORE FEED ROUTES
// ============================

// GET /api/videos/feed
// Home (Reels) Məntiqi: Formatlandıırılmış təsadüfi axın (Yalnız status="active")
// BİRLƏŞDİRİLMİŞ API: provider phone, likeCount, saveCount, isLiked, isSaved hamısı bir response-da
export const getFeedVideos = async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 10, 1), 30);
    const userId = req.user?._id || null;

    // Artıq göstərilmiş videoların ID-ləri (təkrarın qarşısı): ?exclude=id1,id2,...
    const excludeIds = String(req.query.exclude || "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => mongoose.isValidObjectId(s))
      .slice(0, 100)
      .map((s) => new mongoose.Types.ObjectId(s));

    // Guest istifadəçilər üçün 30 saniyəlik Redis keşi (exclude olmayanda)
    const cacheKey = !userId && excludeIds.length === 0 ? `feed:guest:${limit}` : null;
    if (cacheKey) {
      const cached = await getCache(cacheKey);
      if (cached && cached.length > 0) {
        return res.status(200).json({ success: true, count: cached.length, videos: cached });
      }
    }
    let blockedIds = [];

    if (userId) {
      const User = (await import("../models/User.js")).default;
      const currentUser = await User.findById(userId);
      const blockers = await User.find({ blockedUsers: userId }).select("_id");
      blockedIds = [
        ...(currentUser?.blockedUsers || []),
        ...blockers.map(b => b._id)
      ];
    }

    blockedIds = [...blockedIds, ...(await getBlockedProviderIds())];

    const matchStage = { status: "active" };
    if (blockedIds.length > 0) {
      matchStage.providerId = { $nin: blockedIds };
    }
    if (excludeIds.length > 0) {
      matchStage._id = { $nin: excludeIds };
    }

    const pipeline = [
      { $match: matchStage },
      { $sample: { size: limit } },
      // Provider məlumatları — fullName, companyName, phone
      {
        $lookup: {
          from: "users",
          localField: "providerId",
          foreignField: "_id",
          as: "provider",
        },
      },
      { $unwind: "$provider" },
    ];

    // Login olmuş istifadəçi üçün isLiked / isSaved əlavə et
    if (userId) {
      pipeline.push(
        // Like yoxla
        {
          $lookup: {
            from: "videolikes",
            let: { vid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$videoId", "$$vid"] },
                      { $eq: ["$userId", new mongoose.Types.ObjectId(userId)] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "userLike",
          },
        },
        // Save yoxla
        {
          $lookup: {
            from: "videosaves",
            let: { vid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$videoId", "$$vid"] },
                      { $eq: ["$userId", new mongoose.Types.ObjectId(userId)] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "userSave",
          },
        }
      );
    }

    // Final projection
    pipeline.push({
      $project: {
        _id: 1,
        title: 1,
        description: 1,
        price: 1,
        videoUrl: 1,
        thumbnail: 1,
        categoryId: 1,
        duration: 1,
        likeCount: 1,
        viewCount: 1,
        saveCount: 1,
        createdAt: 1,
        provider: {
          _id: "$provider._id",
          fullName: "$provider.fullName",
          companyName: "$provider.providerProfile.companyName",
          phone: "$provider.phone",
          address: "$provider.providerProfile.address",
          profileImage: "$provider.profileImage",
        },
        isLiked: userId
          ? { $gt: [{ $size: "$userLike" }, 0] }
          : { $literal: false },
        isSaved: userId
          ? { $gt: [{ $size: "$userSave" }, 0] }
          : { $literal: false },
      },
    });

    const videos = await Video.aggregate(pipeline);

    if (cacheKey && videos.length > 0) {
      await setCache(cacheKey, videos, 30); // 30 saniyə keşlə
    }

    return res.status(200).json({ success: true, count: videos.length, videos });
  } catch (err) {
    console.error("getFeedVideos error:", err);
    return res.status(500).json({ error: "SERVER_ERROR", message: "Server xətası." });
  }
};

// GET /api/videos/explore
// Explore (Axtarış / Filtrləmə) Məntiqi: Səhifələmə (Pagination), Kateqoriya filteri
// BİRLƏŞDİRİLMİŞ API: provider phone, isLiked, isSaved hamısı bir response-da
export const getExploreVideos = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 15, 1), 50);
    const skip = (page - 1) * limit;
    const userId = req.user?._id || null;

    const { categoryId, search, sort, location, minPrice, maxPrice, providerId } = req.query;
    if (providerId !== undefined && (typeof providerId !== "string" || !mongoose.isValidObjectId(providerId))) {
      return res.status(400).json({ error: "INVALID_PROVIDER", message: "Provider ID formatı yanlışdır." });
    }
    if (categoryId && (typeof categoryId !== "string" || !mongoose.isValidObjectId(categoryId))) {
      return res.status(400).json({ error: "INVALID_CATEGORY", message: "Kateqoriya ID formatı yanlışdır." });
    }

    let blockedIds = [];
    if (userId) {
      const User = (await import("../models/User.js")).default;
      const currentUser = await User.findById(userId);
      const blockers = await User.find({ blockedUsers: userId }).select("_id");
      blockedIds = [
        ...(currentUser?.blockedUsers || []),
        ...blockers.map(b => b._id)
      ];
    }

    blockedIds = [...blockedIds, ...(await getBlockedProviderIds())];

    const matchStage = { status: "active" };
    if (providerId || blockedIds.length > 0) {
      matchStage.providerId = {
        ...(providerId ? { $eq: new mongoose.Types.ObjectId(providerId) } : {}),
        ...(blockedIds.length > 0 ? { $nin: blockedIds } : {}),
      };
    }


    // Kateqoriya filteri
    if (categoryId) {
      matchStage.categoryId = new mongoose.Types.ObjectId(String(categoryId));
    }

    // Ad / açıqlama axtarışı
    if (search) {
      const safeSearch = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchRegex = new RegExp(safeSearch, "i");
      matchStage.$or = [{ title: searchRegex }, { description: searchRegex }];
    }

    // Qiymət aralığı filteri
    if (minPrice !== undefined || maxPrice !== undefined) {
      matchStage.price = {};
      if (minPrice !== undefined && !isNaN(parseFloat(minPrice))) {
        matchStage.price.$gte = parseFloat(minPrice);
      }
      if (maxPrice !== undefined && !isNaN(parseFloat(maxPrice))) {
        matchStage.price.$lte = parseFloat(maxPrice);
      }
    }

    // _id tie-breaker: bərabər dəyərlərdə səhifələr arasında təkrar/buraxılma olmasın
    let sortOption = { createdAt: -1, _id: -1 }; // default: ən yenilər
    if (sort === "trending") sortOption = { viewCount: -1, likeCount: -1, _id: -1 };
    else if (sort === "price_low") sortOption = { price: 1, _id: -1 };
    else if (sort === "price_high") sortOption = { price: -1, _id: -1 };

    // Provider məlumatları — fullName, companyName, phone, address
    const providerLookup = [
      {
        $lookup: {
          from: "users",
          localField: "providerId",
          foreignField: "_id",
          as: "provider",
        },
      },
      { $unwind: "$provider" },
    ];

    const basePipeline = [{ $match: matchStage }];

    // Location filteri provider-in address-inə görədir, ona görə bu halda lookup əvvəl lazımdır.
    // Əks halda lookup yalnız səhifədəki videolara tətbiq olunur (bütün videolara yox).
    if (location) {
      const safeLocation = String(location).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const locationRegex = new RegExp(safeLocation, "i");
      basePipeline.push(...providerLookup, {
        $match: { "provider.providerProfile.address": locationRegex },
      });
    }

    const dataPipeline = [
      { $sort: sortOption },
      { $skip: skip },
      { $limit: limit },
      ...(location ? [] : providerLookup),
    ];

    // Login olmuş istifadəçi üçün isLiked / isSaved əlavə et
    if (userId) {
      dataPipeline.push(
        {
          $lookup: {
            from: "videolikes",
            let: { vid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$videoId", "$$vid"] },
                      { $eq: ["$userId", new mongoose.Types.ObjectId(userId)] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "userLike",
          },
        },
        {
          $lookup: {
            from: "videosaves",
            let: { vid: "$_id" },
            pipeline: [
              {
                $match: {
                  $expr: {
                    $and: [
                      { $eq: ["$videoId", "$$vid"] },
                      { $eq: ["$userId", new mongoose.Types.ObjectId(userId)] },
                    ],
                  },
                },
              },
              { $limit: 1 },
            ],
            as: "userSave",
          },
        }
      );
    }

    // Final projection — publicId göndərmirik
    dataPipeline.push({
      $project: {
        _id: 1,
        title: 1,
        description: 1,
        price: 1,
        videoUrl: 1,
        thumbnail: 1,
        categoryId: 1,
        duration: 1,
        likeCount: 1,
        viewCount: 1,
        saveCount: 1,
        createdAt: 1,
        provider: {
          _id: "$provider._id",
          fullName: "$provider.fullName",
          companyName: "$provider.providerProfile.companyName",
          phone: "$provider.phone",
          address: "$provider.providerProfile.address",
          profileImage: "$provider.profileImage",
        },
        isLiked: userId
          ? { $gt: [{ $size: "$userLike" }, 0] }
          : { $literal: false },
        isSaved: userId
          ? { $gt: [{ $size: "$userSave" }, 0] }
          : { $literal: false },
      },
    });

    basePipeline.push({
      $facet: {
        metadata: [{ $count: "total" }],
        data: dataPipeline,
      },
    });

    const result = await Video.aggregate(basePipeline);
    const total = result[0]?.metadata[0]?.total || 0;
    const videos = result[0]?.data || [];

    return res.status(200).json({
      success: true,
      count: videos.length,
      total,
      page,
      totalPages: Math.ceil(total / limit),
      videos,
    });
  } catch (err) {
    console.error("getExploreVideos error:", err);
    return res.status(500).json({ error: "SERVER_ERROR", message: "Server xətası." });
  }
};

// GET /api/videos/:id/public — Deep link fallback səhifəsi üçün ictimai video məlumatı
export const getPublicVideoById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ error: "NOT_FOUND", message: "Video tapılmadı." });
    }

    const video = await Video.findOne({ _id: id, status: "active" })
      .select("title description thumbnail videoUrl duration viewCount likeCount createdAt providerId")
      .lean();

    if (!video) {
      return res.status(404).json({ error: "NOT_FOUND", message: "Video tapılmadı və ya aktiv deyil." });
    }

    // Bloklanmış provider-in videosu paylaşım linki ilə də açılmasın
    if (await User.exists({ _id: video.providerId, isBlocked: true })) {
      return res.status(404).json({ error: "NOT_FOUND", message: "Video tapılmadı və ya aktiv deyil." });
    }

    const { providerId, ...publicVideo } = video;
    return res.status(200).json({ success: true, video: publicVideo });
  } catch (err) {
    console.error("getPublicVideoById error:", err);
    return res.status(500).json({ error: "SERVER_ERROR", message: "Server xətası." });
  }
};
