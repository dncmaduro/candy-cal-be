import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
  Req,
  Res
} from "@nestjs/common"
import { Response } from "express"
import { JwtAuthGuard } from "../auth/jwt-auth.guard"
import { PermissionsGuard } from "../permissions/permissions.guard"
import { DeliveredRequestsService } from "./deliveredrequests.service"
import { Permissions } from "../permissions/permissions.decorator"
import { DeliveredRequestDto } from "./dto/deliveredrequests.dto"
import { DeliveredRequest } from "../database/mongoose/schemas/DeliveredRequest"
import { SystemLogsService } from "../systemlogs/systemlogs.service"

@Controller("deliveredrequests")
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class DeliveredRequestsController {
  constructor(
    private readonly deliveredRequestsService: DeliveredRequestsService,
    private readonly systemLogsService: SystemLogsService
  ) {}

  @Permissions()
  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createDeliveredRequest(
    @Body() request: DeliveredRequestDto,
    @Req() req
  ): Promise<DeliveredRequest> {
    const created = await this.deliveredRequestsService.createRequest(request)
    void this.systemLogsService.createSystemLog(
      {
        type: "delivered",
        action: "request_created",
        entity: "delivered_request",
        result: "success"
      },
      req.user.userId
    )
    return created
  }

  @Permissions()
  @Post(":id/comment")
  @HttpCode(HttpStatus.OK)
  async addComment(
    @Param("id") requestId: string,
    @Body()
    comment: { userId: string; name: string; text: string; date: Date },
    @Req() req
  ): Promise<DeliveredRequest> {
    const res = await this.deliveredRequestsService.addComment(
      requestId,
      comment
    )
    void this.systemLogsService.createSystemLog(
      {
        type: "delivered",
        action: "comment_added",
        entity: "delivered_request",
        entityId: requestId,
        result: "success"
      },
      req.user.userId
    )
    return res
  }

  @Permissions()
  @Patch(":id/accept")
  @HttpCode(HttpStatus.OK)
  async acceptRequest(
    @Param("id") id: string,
    @Req() req
  ): Promise<DeliveredRequest> {
    const res = await this.deliveredRequestsService.acceptRequest(id)
    void this.systemLogsService.createSystemLog(
      {
        type: "delivered",
        action: "accepted",
        entity: "delivered_request",
        entityId: id,
        result: "success"
      },
      req.user.userId
    )
    return res
  }

  @Permissions()
  @Get("search")
  @HttpCode(HttpStatus.OK)
  async searchRequests(
    @Req() req,
    @Query("channelId") channelId?: string,
    @Query("startDate") startDate?: string,
    @Query("endDate") endDate?: string,
    @Query("page") page = 1,
    @Query("limit") limit = 10,
    @Query("channel") channel?: string
  ): Promise<{ requests: DeliveredRequest[]; total: number }> {
    const selectedChannelId = channelId?.trim() || channel?.trim()
    const res = await this.deliveredRequestsService.searchRequests(
      selectedChannelId,
      startDate,
      endDate,
      page,
      limit
    )
    void this.systemLogsService.createSystemLog(
      {
        type: "delivered",
        action: "search",
        entity: "delivered_request",
        result: "success",
        meta: {
          channelId: selectedChannelId,
          startDate,
          endDate,
          page,
          limit
        }
      },
      req.user.userId
    )
    return res
  }

  @Permissions("api.deliveredrequests.export-xlsx")
  @Get("export/xlsx")
  @HttpCode(HttpStatus.OK)
  async exportRequestsXlsx(
    @Req() req,
    @Res() res: Response,
    @Query("channelId") channelId?: string,
    @Query("startDate") startDate?: string,
    @Query("endDate") endDate?: string,
    @Query("channel") channel?: string
  ): Promise<void> {
    const selectedChannelId = channelId?.trim() || channel?.trim()
    const buffer = await this.deliveredRequestsService.exportRequestsXlsx(
      selectedChannelId,
      startDate,
      endDate
    )
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="bao-cao-xuat-kho-${Date.now()}.xlsx"`
    )
    res.send(buffer)

    void this.systemLogsService.createSystemLog(
      {
        type: "delivered",
        action: "export_xlsx",
        entity: "delivered_request",
        result: "success",
        meta: {
          channelId: selectedChannelId,
          startDate,
          endDate
        }
      },
      req.user.userId
    )
  }

  @Permissions()
  @Get(":requestId")
  @HttpCode(HttpStatus.OK)
  async getRequest(
    @Param("requestId") requestId: string,
    @Query("channelId") channelId?: string,
    @Query("channel") channel?: string
  ): Promise<DeliveredRequest> {
    return this.deliveredRequestsService.getRequest(
      requestId,
      channelId?.trim() || channel?.trim()
    )
  }

  @Permissions()
  @Patch(":requestId/undo-request")
  @HttpCode(HttpStatus.OK)
  async undoAcceptRequest(
    @Param("requestId") requestId: string,
    @Req() req
  ): Promise<DeliveredRequest> {
    const res = await this.deliveredRequestsService.undoAcceptRequest(requestId)
    void this.systemLogsService.createSystemLog(
      {
        type: "delivered",
        action: "undo_accept",
        entity: "delivered_request",
        entityId: requestId,
        result: "success"
      },
      req.user.userId
    )
    return res
  }
}
