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
import { endOfDay, startOfDay } from "date-fns"
import { formatInTimeZone, fromZonedTime } from "date-fns-tz"
import * as ExcelJS from "exceljs"
import { StorageLogsService } from "../storagelogs/storagelogs.service"
import { NotificationsService } from "../notifications/notifications.service"
import { NotificationDto } from "../notifications/dto/notifications.dto"

type ExportAggregate = {
  itemId: string
  code: string
  name: string
  channelName: string
  quantity: number
  requestCount: number
}

type DailyExportAggregate = ExportAggregate & {
  dateKey: string
  dateLabel: string
}

const DELIVERED_REQUEST_TIME_ZONE = "Asia/Ho_Chi_Minh"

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

  private parseExportDate(value: string, fieldName: string): string {
    const rawValue = value.trim()
    if (!rawValue) {
      throw new BadRequestException(`${fieldName} không hợp lệ`)
    }

    if (/^\d{4}-\d{2}-\d{2}$/.test(rawValue)) {
      const businessDate = fromZonedTime(
        `${rawValue}T00:00:00`,
        DELIVERED_REQUEST_TIME_ZONE
      )

      if (
        Number.isNaN(businessDate.getTime()) ||
        formatInTimeZone(
          businessDate,
          DELIVERED_REQUEST_TIME_ZONE,
          "yyyy-MM-dd"
        ) !== rawValue
      ) {
        throw new BadRequestException(`${fieldName} không hợp lệ`)
      }

      return rawValue
    }

    const hasExplicitTimeZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(rawValue)
    const parsedDate = hasExplicitTimeZone
      ? new Date(rawValue)
      : fromZonedTime(rawValue, DELIVERED_REQUEST_TIME_ZONE)

    if (Number.isNaN(parsedDate.getTime())) {
      throw new BadRequestException(`${fieldName} không hợp lệ`)
    }

    return formatInTimeZone(
      parsedDate,
      DELIVERED_REQUEST_TIME_ZONE,
      "yyyy-MM-dd"
    )
  }

  private getExportDateRange(startDate?: string, endDate?: string): {
    start?: Date
    end?: Date
    startKey?: string
    endKey?: string
  } {
    const startKey = startDate
      ? this.parseExportDate(startDate, "Ngày bắt đầu")
      : undefined
    const endKey = endDate
      ? this.parseExportDate(endDate, "Ngày kết thúc")
      : undefined

    if (startKey && endKey && startKey > endKey) {
      throw new BadRequestException(
        "Ngày bắt đầu phải nhỏ hơn hoặc bằng ngày kết thúc"
      )
    }

    return {
      start: startKey
        ? fromZonedTime(
            `${startKey}T00:00:00`,
            DELIVERED_REQUEST_TIME_ZONE
          )
        : undefined,
      end: endKey
        ? fromZonedTime(
            `${endKey}T23:59:59.999`,
            DELIVERED_REQUEST_TIME_ZONE
          )
        : undefined,
      startKey,
      endKey
    }
  }

  private getChannelFilter(channelId?: string): Record<string, string> {
    const normalizedChannelId = channelId?.trim()
    if (!normalizedChannelId) return {}

    if (!Types.ObjectId.isValid(normalizedChannelId)) {
      throw new BadRequestException("Channel không hợp lệ")
    }

    return { channel: normalizedChannelId }
  }

  private getExportChannel(request: DeliveredRequest): {
    id: string
    name: string
  } {
    const channel = request.channel as unknown as
      | Types.ObjectId
      | { _id?: Types.ObjectId; name?: string }
      | null
      | undefined

    if (!channel) {
      return { id: "", name: "Không xác định" }
    }

    if (typeof channel === "object" && "name" in channel) {
      return {
        id: channel._id?.toString() || "",
        name: channel.name || "Không xác định"
      }
    }

    return { id: channel.toString(), name: "Không xác định" }
  }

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
      await this.storageLogsService.createRequest({
        items: req.items.map((item) => ({
          _id: item._id.toString(),
          quantity: item.quantity
        })),
        status: "delivered",
        date: req.date,
        note: req.note,
        deliveredRequestId: requestId,
        tag
      })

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
      const query: any = { ...this.getChannelFilter(channelId) }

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
      if (error instanceof BadRequestException) throw error
      throw new InternalServerErrorException("Internal server error")
    }
  }

  async exportRequestsXlsx(
    channelId?: string,
    startDate?: string,
    endDate?: string
  ): Promise<Buffer> {
    const query: any = { ...this.getChannelFilter(channelId) }
    const dateRange = this.getExportDateRange(startDate, endDate)

    if (dateRange.start && dateRange.end) {
      query.date = { $gte: dateRange.start, $lte: dateRange.end }
    } else if (dateRange.start) {
      query.date = { $gte: dateRange.start }
    } else if (dateRange.end) {
      query.date = { $lte: dateRange.end }
    }

    const requests = await this.deliveredRequestModel
      .find(query)
      .populate("channel", "name")
      .sort({ date: 1 })
      .lean()
      .exec()

    const itemIds = [
      ...new Set(
        requests.flatMap((request) =>
          (request.items || []).map((item) => item._id.toString())
        )
      )
    ]
    const storageItems = itemIds.length
      ? await this.storageItemModel
          .find({ _id: { $in: itemIds } })
          .select("_id code name")
          .lean()
          .exec()
      : []
    const itemCatalog = new Map(
      storageItems.map((item) => [
        item._id.toString(),
        { code: item.code, name: item.name }
      ])
    )

    const summaryMap = new Map<string, ExportAggregate>()
    const dailyMap = new Map<string, DailyExportAggregate>()
    let totalQuantity = 0

    for (const request of requests) {
      const requestDate = new Date(request.date)
      const dateKey = formatInTimeZone(
        requestDate,
        DELIVERED_REQUEST_TIME_ZONE,
        "yyyy-MM-dd"
      )
      const dateLabel = formatInTimeZone(
        requestDate,
        DELIVERED_REQUEST_TIME_ZONE,
        "dd/MM/yyyy"
      )
      const channel = this.getExportChannel(request)
      const itemIdsInRequest = new Set<string>()

      for (const requestItem of request.items || []) {
        const itemId = requestItem._id.toString()
        const quantity = Number(requestItem.quantity) || 0
        const item = itemCatalog.get(itemId)
        const itemInfo = {
          itemId,
          code: item?.code || itemId,
          name: item?.name || "Không xác định"
        }

        itemIdsInRequest.add(itemId)
        totalQuantity += quantity

        const summaryKey = `${channel.id}:${itemId}`
        const summary = summaryMap.get(summaryKey) || {
          ...itemInfo,
          channelName: channel.name,
          quantity: 0,
          requestCount: 0
        }
        summary.quantity += quantity
        summaryMap.set(summaryKey, summary)

        const dailyKey = `${dateKey}:${channel.id}:${itemId}`
        const daily = dailyMap.get(dailyKey) || {
          ...itemInfo,
          channelName: channel.name,
          dateKey,
          dateLabel,
          quantity: 0,
          requestCount: 0
        }
        daily.quantity += quantity
        dailyMap.set(dailyKey, daily)
      }

      for (const itemId of itemIdsInRequest) {
        const summary = summaryMap.get(`${channel.id}:${itemId}`)
        if (summary) summary.requestCount += 1

        const daily = dailyMap.get(`${dateKey}:${channel.id}:${itemId}`)
        if (daily) daily.requestCount += 1
      }
    }

    const summaryRows = Array.from(summaryMap.values()).sort(
      (left, right) =>
        left.channelName.localeCompare(right.channelName, "vi") ||
        left.code.localeCompare(right.code, "vi") ||
        left.name.localeCompare(right.name, "vi")
    )
    const dailyRows = Array.from(dailyMap.values()).sort(
      (left, right) =>
        left.dateKey.localeCompare(right.dateKey) ||
        left.channelName.localeCompare(right.channelName, "vi") ||
        left.code.localeCompare(right.code, "vi") ||
        left.name.localeCompare(right.name, "vi")
    )

    const workbook = new ExcelJS.Workbook()
    workbook.creator = "MyCandy"
    workbook.created = new Date()

    const baseFont = { name: "Times New Roman", size: 11 }
    const border = {
      top: { style: "thin" as const, color: { argb: "FFD9E1F2" } },
      left: { style: "thin" as const, color: { argb: "FFD9E1F2" } },
      bottom: { style: "thin" as const, color: { argb: "FFD9E1F2" } },
      right: { style: "thin" as const, color: { argb: "FFD9E1F2" } }
    }
    const headerFill = {
      type: "pattern" as const,
      pattern: "solid" as const,
      fgColor: { argb: "FF4472C4" }
    }
    const totalFill = {
      type: "pattern" as const,
      pattern: "solid" as const,
      fgColor: { argb: "FFD9EAD3" }
    }

    const styleCells = (worksheet: ExcelJS.Worksheet) => {
      worksheet.eachRow({ includeEmpty: true }, (row) => {
        row.eachCell({ includeEmpty: true }, (cell) => {
          cell.font = { ...cell.font, ...baseFont }
          cell.alignment = {
            vertical: "middle",
            wrapText: true,
            ...cell.alignment
          }
        })
      })
    }

    const styleTitle = (worksheet: ExcelJS.Worksheet) => {
      const titleCell = worksheet.getCell("A1")
      titleCell.font = { ...baseFont, size: 14, bold: true }
      titleCell.alignment = {
        horizontal: "center",
        vertical: "middle"
      }
      worksheet.getRow(1).height = 28
      worksheet.getRow(2).height = 22
    }

    const styleHeader = (row: ExcelJS.Row) => {
      row.height = 24
      row.eachCell((cell) => {
        cell.font = { ...baseFont, bold: true, color: { argb: "FFFFFFFF" } }
        cell.fill = headerFill
        cell.border = border
        cell.alignment = {
          horizontal: "center",
          vertical: "middle",
          wrapText: true
        }
      })
    }

    const styleTotal = (row: ExcelJS.Row) => {
      row.eachCell((cell) => {
        cell.font = { ...baseFont, bold: true }
        cell.fill = totalFill
        cell.border = border
      })
    }

    const periodStart = dateRange.startKey
      ? dateRange.startKey.split("-").reverse().join("/")
      : ""
    const periodEnd = dateRange.endKey
      ? dateRange.endKey.split("-").reverse().join("/")
      : ""
    const periodLabel =
      periodStart && periodEnd
        ? `${periodStart} - ${periodEnd}`
        : periodStart
          ? `Từ ${periodStart}`
          : periodEnd
            ? `Đến ${periodEnd}`
            : "Tất cả thời gian"
    const filterLabel = `Khoảng thời gian: ${periodLabel} | Kênh: ${channelId ? "Đã lọc" : "Tất cả các kênh"}`

    const summarySheet = workbook.addWorksheet("Tổng hợp")
    summarySheet.columns = [
      { width: 8 },
      { width: 24 },
      { width: 18 },
      { width: 38 },
      { width: 18 },
      { width: 14 }
    ]
    summarySheet.mergeCells("A1:F1")
    summarySheet.getCell("A1").value = "BÁO CÁO TỔNG HỢP HÀNG XUẤT KHO"
    summarySheet.mergeCells("A2:F2")
    summarySheet.getCell("A2").value = filterLabel
    summarySheet.addRow([
      "Số lệnh xuất kho",
      requests.length,
      "Đã duyệt",
      requests.filter((request) => request.accepted).length,
      `Tổng số lượng: ${totalQuantity}`
    ])
    summarySheet.addRow([])
    const summaryHeader = summarySheet.addRow([
      "STT",
      "Kênh",
      "Mã hàng",
      "Tên mặt hàng",
      "Tổng số lượng",
      "Số lệnh"
    ])
    styleHeader(summaryHeader)
    summaryRows.forEach((row, index) => {
      summarySheet.addRow([
        index + 1,
        row.channelName,
        row.code,
        row.name,
        row.quantity,
        row.requestCount
      ])
    })
    if (summaryRows.length > 0) {
      const totalRow = summarySheet.addRow([
        "",
        "",
        "",
        "TỔNG CỘNG",
        totalQuantity,
        requests.length
      ])
      styleTotal(totalRow)
    }
    summarySheet.views = [{ state: "frozen", ySplit: 5 }]
    summarySheet.autoFilter = {
      from: "A5",
      to: `F${Math.max(5, summarySheet.rowCount)}`
    }
    styleTitle(summarySheet)
    styleCells(summarySheet)

    const dailySheet = workbook.addWorksheet("Theo ngày")
    dailySheet.columns = [
      { width: 16 },
      { width: 24 },
      { width: 18 },
      { width: 38 },
      { width: 16 },
      { width: 14 }
    ]
    dailySheet.mergeCells("A1:F1")
    dailySheet.getCell("A1").value = "BÁO CÁO HÀNG XUẤT KHO THEO NGÀY"
    dailySheet.mergeCells("A2:F2")
    dailySheet.getCell("A2").value = filterLabel
    dailySheet.addRow([])
    const dailyHeader = dailySheet.addRow([
      "Ngày xuất",
      "Kênh",
      "Mã hàng",
      "Tên mặt hàng",
      "Số lượng",
      "Số lệnh"
    ])
    styleHeader(dailyHeader)
    dailyRows.forEach((row) => {
      dailySheet.addRow([
        row.dateLabel,
        row.channelName,
        row.code,
        row.name,
        row.quantity,
        row.requestCount
      ])
    })
    if (dailyRows.length > 0) {
      const totalRow = dailySheet.addRow([
        "",
        "",
        "",
        "TỔNG CỘNG",
        totalQuantity,
        requests.length
      ])
      styleTotal(totalRow)
    }
    dailySheet.views = [{ state: "frozen", ySplit: 4 }]
    dailySheet.autoFilter = {
      from: "A4",
      to: `F${Math.max(4, dailySheet.rowCount)}`
    }
    styleTitle(dailySheet)
    styleCells(dailySheet)

    return Buffer.from(await workbook.xlsx.writeBuffer())
  }

  async getRequest(
    idOrDate: string,
    channelId?: string
  ): Promise<DeliveredRequest> {
    try {
      if (Types.ObjectId.isValid(idOrDate)) {
        const request = await this.deliveredRequestModel
          .findOne({
            _id: idOrDate,
            ...this.getChannelFilter(channelId)
          })
          .populate("channel")
        if (!request) throw new BadRequestException("Không tìm thấy yêu cầu")
        return request
      }

      const start = startOfDay(new Date(idOrDate))
      const end = endOfDay(new Date(idOrDate))

      const query: any = {
        date: { $gte: start, $lte: end },
        ...this.getChannelFilter(channelId)
      }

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
