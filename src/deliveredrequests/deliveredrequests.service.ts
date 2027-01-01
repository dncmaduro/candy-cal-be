import {
  Injectable,
  BadRequestException,
  InternalServerErrorException
} from "@nestjs/common"
import { InjectModel } from "@nestjs/mongoose"
import { Model, Types } from "mongoose"
import { DeliveredRequest } from "../database/mongoose/schemas/DeliveredRequest"
import { StorageItem } from "../database/mongoose/schemas/StorageItem"
import { DeliveredRequestDto } from "./dto/deliveredrequests.dto"
import { startOfDay, endOfDay } from "date-fns"
import { StorageLogsService } from "../storagelogs/storagelogs.service"
import { NotificationsService } from "../notifications/notifications.service"
import { NotificationDto } from "../notifications/dto/notifications.dto"

@Injectable()
export class DeliveredRequestsService {
  constructor(
    @InjectModel("deliveredrequests")
    private readonly deliveredRequestModel: Model<DeliveredRequest>,
    @InjectModel("storageitems")
    private readonly storageItemModel: Model<StorageItem>,
    private readonly storageLogsService: StorageLogsService,
    private readonly notificationsService: NotificationsService
  ) {}

  async createRequest(request: DeliveredRequestDto): Promise<DeliveredRequest> {
    const start = startOfDay(new Date(request.date))
    const end = endOfDay(new Date(request.date))

    const baseQuery: any = { date: { $gte: start, $lte: end } }
    if (request.channelId) baseQuery.channel = request.channelId

    const existed = await this.deliveredRequestModel.findOne({
      ...baseQuery,
      accepted: true
    })

    if (existed) {
      throw new BadRequestException(
        "Không thể tạo/sửa yêu cầu đã được xác nhận"
      )
    }

    const newRequest = await this.deliveredRequestModel
      .findOneAndUpdate(
        baseQuery,
        {
          $set: {
            items: request.items,
            note: request.note,
            date: request.date,
            ...(request.channelId ? { channel: request.channelId } : {}),
            updatedAt: Date.now()
          }
        },
        { upsert: true, new: true }
      )
      .populate("channel")

    const notification: NotificationDto = {
      title: "Yêu cầu xuất kho cho vận đơn",
      content: `Yêu cầu giao hàng đã được cập nhật cho ngày ${newRequest.date.toLocaleDateString()}`,
      createdAt: new Date(),
      type: "delivered-request",
      link: `/delivered-requests`
    }

    this.notificationsService.createNotificationsForRoles(
      notification,
      "accounting-emp"
    )

    return newRequest
  }

  async addComment(
    requestId: string,
    comment: {
      userId: string
      name: string
      text: string
      date: Date
    }
  ): Promise<DeliveredRequest> {
    try {
      const updated = await this.deliveredRequestModel
        .findByIdAndUpdate(
          requestId,
          { $push: { comments: comment } },
          { new: true }
        )
        .populate("channel")
      if (!updated) throw new BadRequestException("Không tìm thấy yêu cầu")
      return updated
    } catch (error) {
      console.error(error)
      throw error
    }
  }

  async acceptRequest(requestId: string): Promise<DeliveredRequest> {
    try {
      const req = await this.deliveredRequestModel
        .findById(requestId)
        .populate("channel")
      if (!req) throw new BadRequestException("Không tìm thấy yêu cầu")
      if (req.accepted) throw new BadRequestException("Đã được chấp nhận rồi")

      const requestedByItemId = new Map<string, number>()
      for (const reqItem of req.items) {
        const itemId = reqItem._id.toString()
        requestedByItemId.set(
          itemId,
          (requestedByItemId.get(itemId) || 0) + reqItem.quantity
        )
      }

      const itemIds = Array.from(requestedByItemId.keys())
      const storageItems = await this.storageItemModel.find({
        _id: { $in: itemIds }
      })
      const storageItemById = new Map(
        storageItems.map((item) => [item._id.toString(), item])
      )

      for (const [itemId, requestedQuantity] of requestedByItemId.entries()) {
        const item = storageItemById.get(itemId)
        if (!item) {
          throw new BadRequestException(`Không tìm thấy mặt hàng ${itemId}`)
        }
        const nextRestQuantity = item.restQuantity.quantity - requestedQuantity
        if (nextRestQuantity < 0) {
          throw new BadRequestException(
            `Không thể duyệt yêu cầu vì sẽ làm số lượng kho bị âm cho mặt hàng ${item.name}. Vui lòng kiểm tra lại số lượng kho hoặc lịch sử nhập/xuất kho.`
          )
        }
      }

      req.accepted = true
      req.updatedAt = new Date()
      await req.save()

      // Determine tag based on channel platform
      let tag = "deliver-shopee" // default
      if (req.channel) {
        const channel = req.channel as any
        if (channel.platform === "tiktokshop") {
          tag = "deliver-tiktokshop"
        }
      }

      // Create single storage log with all items instead of multiple logs
      await this.storageLogsService.createRequest(
        {
          items: req.items.map((item) => ({
            _id: item._id.toString(),
            quantity: item.quantity
          })),
          status: "delivered",
          date: req.date,
          note: req.note,
          deliveredRequestId: requestId,
          tag
        },
        `delivered-request:${requestId}`
      )

      return req
    } catch (error) {
      console.error(error)
      throw error
    }
  }

  async searchRequests(
    channelId?: string,
    startDate?: string,
    endDate?: string,
    page = 1,
    limit = 10
  ): Promise<{ requests: DeliveredRequest[]; total: number }> {
    try {
      const query: any = {}

      if (channelId) query.channel = channelId

      if (startDate && endDate) {
        query.date = { $gte: new Date(startDate), $lte: new Date(endDate) }
      } else if (startDate) {
        query.date = { $gte: new Date(startDate) }
      } else if (endDate) {
        query.date = { $lte: new Date(endDate) }
      }

      const skip = (page - 1) * limit

      const [requests, total] = await Promise.all([
        this.deliveredRequestModel
          .find(query)
          .populate("channel")
          .sort({ date: -1 })
          .skip(skip)
          .limit(limit)
          .exec(),
        this.deliveredRequestModel.countDocuments(query)
      ])

      return { requests, total }
    } catch (error) {
      console.error(error)
      throw new InternalServerErrorException("Internal server error")
    }
  }

  async getRequest(
    idOrDate: string,
    channelId?: string
  ): Promise<DeliveredRequest> {
    try {
      if (Types.ObjectId.isValid(idOrDate)) {
        const request = await this.deliveredRequestModel
          .findById(idOrDate)
          .populate("channel")
        if (!request) throw new BadRequestException("Không tìm thấy yêu cầu")
        return request
      }

      const start = startOfDay(new Date(idOrDate))
      const end = endOfDay(new Date(idOrDate))

      const query: any = { date: { $gte: start, $lte: end } }
      if (channelId) query.channel = channelId

      const request = await this.deliveredRequestModel
        .findOne(query)
        .populate("channel")

      if (!request) {
        throw new BadRequestException("Không tìm thấy yêu cầu")
      }

      return request
    } catch (error) {
      console.error(error)
      if (error instanceof BadRequestException) throw error
      throw new InternalServerErrorException("Internal server error")
    }
  }

  async undoAcceptRequest(requestId: string): Promise<DeliveredRequest> {
    try {
      const req = await this.deliveredRequestModel
        .findById(requestId)
        .populate("channel")
      if (!req) throw new BadRequestException("Không tìm thấy yêu cầu")
      if (!req.accepted) throw new BadRequestException("Chưa được chấp nhận")

      // Undo all storage logs related to this request
      await this.storageLogsService.deleteStorageLogsCreatedByDeliveredRequest(
        requestId,
        {
          allowNegativeQuantities: false,
          precheckNegative: true
        }
      )

      req.accepted = false
      req.updatedAt = new Date()
      await req.save()

      return req
    } catch (error) {
      console.error(error)
      throw error
    }
  }
}
