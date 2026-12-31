import {
  Controller,
  Param,
  Post,
  RawBodyRequest,
  Req,
  Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { PaymentService } from '@gitroom/nestjs-libraries/services/payment/payment.service';

@ApiTags('Payment')
@Controller('/payment')
export class PaymentController {
  constructor(private readonly _paymentService: PaymentService) {}

  @Post('/:provider')
  async webhook(
    @Param('provider') provider: string,
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) response: Response
  ) {
    const result = await this._paymentService.webhook(
      provider,
      req.rawBody,
      req.headers
    );
    if (result?.retry) {
      response.status(503);
    }
    return result;
  }
}
