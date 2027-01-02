import { Controller, Post, RawBodyRequest, Req, Res } from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiTags } from '@nestjs/swagger';
import { PaymentService } from '@gitroom/nestjs-libraries/services/payment/payment.service';

@ApiTags('Stripe')
@Controller('/stripe')
export class StripeController {
  constructor(private readonly _paymentService: PaymentService) {}

  @Post('/')
  async stripe(
    @Req() req: RawBodyRequest<Request>,
    @Res({ passthrough: true }) response: Response
  ) {
    const result = await this._paymentService.webhook(
      'stripe',
      req.rawBody,
      req.headers
    );
    if (result?.retry) {
      response.status(503);
    }
    return result;
  }
}
