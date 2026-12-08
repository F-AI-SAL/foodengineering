import { IsString, Length, MaxLength } from "class-validator";

export class MfaVerifyDto {
  @IsString()
  @MaxLength(2048)
  mfaToken!: string;

  /** 6-digit authenticator code, or a recovery code. */
  @IsString()
  @Length(6, 16)
  code!: string;
}

export class MfaTokenOnlyDto {
  @IsString()
  @MaxLength(2048)
  mfaToken!: string;
}

export class MfaEnrollConfirmDto {
  @IsString()
  @Length(6, 7)
  code!: string;
}

export class MfaEnrollLoginConfirmDto extends MfaTokenOnlyDto {
  @IsString()
  @Length(6, 7)
  code!: string;
}
